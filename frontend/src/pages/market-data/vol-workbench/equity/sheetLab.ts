/**
 * Sheet lab state: the loaded option-quote sheet as editable rows, the edits
 * with an undo / redo list, the "what if" presets, and the diff of two engine
 * runs. Pure functions (unit-tested). Edits change QUOTES (the input); every
 * vol, parameter and verdict shown comes from the engine — the diff only
 * subtracts and compares numbers the engine returned.
 */
import { gridSmiles } from './mapping';
import type { CalibrateResult, FitMethod, FitQuote, OptionQuoteLine, OptionQuoteSheet } from './types';

export const EDITABLE_FIELDS = ['call_bid', 'call_ask', 'put_bid', 'put_ask'] as const;
export type EditableField = (typeof EDITABLE_FIELDS)[number];

export interface LabRow {
  /** Index in the original sheet (stable across edits and drops). */
  id: number;
  line: OptionQuoteLine;
  dropped: boolean;
}

interface RowState {
  line: OptionQuoteLine;
  dropped: boolean;
}

export interface LabPatch {
  id: number;
  before: RowState;
  after: RowState;
}

export interface LabEdit {
  label: string;
  /** Set on tick nudges: consecutive nudges of the same cell merge into one undo step. */
  nudge?: { id: number; field: EditableField; ticks: number };
  /** Expiry the edit touched (the smile the diff shows). */
  expiry: string;
  patches: LabPatch[];
}

export interface LabState {
  original: OptionQuoteLine[];
  rows: LabRow[];
  undo: LabEdit[];
  redo: LabEdit[];
  /** Bumped on every change of `rows` (the debounce and the run keys read it). */
  version: number;
  /** Expiry of the last edit / undo / redo. */
  lastExpiry: string | null;
}

export type LabPreset = 'widen3' | 'cross' | 'shiftExpiry' | 'dropExpiry';

export type LabAction =
  | { type: 'init'; sheet: OptionQuoteSheet }
  | { type: 'setCell'; id: number; field: EditableField; value: number | undefined }
  | { type: 'preset'; preset: 'widen3' | 'cross'; id: number }
  | { type: 'preset'; preset: 'shiftExpiry' | 'dropExpiry'; expiry: string }
  | { type: 'nudge'; id: number; field: EditableField; ticks: number }
  | { type: 'undo' }
  | { type: 'redo' }
  | { type: 'reset' };

export const PRESET_LABEL: Record<LabPreset, string> = {
  widen3: 'widen the spread ×3',
  cross: 'cross the quote (bid > ask)',
  shiftExpiry: 'shift the expiry −20 % (prices ×0.8)',
  dropExpiry: 'drop the expiry',
};

export function initLab(sheet: OptionQuoteSheet): LabState {
  const original = sheet.quotes.map((q) => ({ ...q }));
  return {
    original,
    rows: original.map((line, id) => ({ id, line, dropped: false })),
    undo: [],
    redo: [],
    version: 0,
    lastExpiry: null,
  };
}

function sameLine(a: OptionQuoteLine, b: OptionQuoteLine): boolean {
  return EDITABLE_FIELDS.every((f) => a[f] === b[f]) && a.strike === b.strike && a.expiry === b.expiry;
}

/** A row differs from the loaded sheet (edited or dropped). */
export function isEdited(state: LabState, row: LabRow): boolean {
  return row.dropped || !sameLine(row.line, state.original[row.id]);
}

export function editedCount(state: LabState): number {
  return state.rows.reduce((n, r) => n + (isEdited(state, r) ? 1 : 0), 0);
}

// Float noise only (1e-9 of a price unit): a nudge keeps the quote's own precision.
const round = (v: number) => Math.round(v * 1e9) / 1e9;

/** Each two-way side's spread ×factor around its mid (bid floored at 0). */
export function widenSpread(line: OptionQuoteLine, factor = 3): OptionQuoteLine {
  const out = { ...line };
  for (const [b, a] of [['call_bid', 'call_ask'], ['put_bid', 'put_ask']] as const) {
    const bid = line[b];
    const ask = line[a];
    if (bid === undefined || ask === undefined) continue;
    const mid = (bid + ask) / 2;
    const half = ((ask - bid) / 2) * factor;
    out[b] = round(Math.max(0, mid - half));
    out[a] = round(mid + half);
  }
  return out;
}

/** Cross the call side (the put side when the call has no two-way quote): bid above ask. */
export function crossQuote(line: OptionQuoteLine): OptionQuoteLine {
  const side = line.call_bid !== undefined && line.call_ask !== undefined ? 'call' : 'put';
  const b = `${side}_bid` as const;
  const a = `${side}_ask` as const;
  const bid = line[b];
  const ask = line[a];
  if (bid === undefined || ask === undefined) return { ...line };
  const out = { ...line };
  if (bid < ask) {
    out[b] = ask;
    out[a] = bid;
  } else {
    out[b] = round(ask + Math.max(0.05, Math.abs(ask) * 0.05));
  }
  return out;
}

/** Every price of the line ×factor (bids and asks of both sides). */
export function scalePrices(line: OptionQuoteLine, factor: number): OptionQuoteLine {
  const out = { ...line };
  for (const f of EDITABLE_FIELDS) {
    const v = line[f];
    if (v !== undefined) out[f] = round(v * factor);
  }
  return out;
}

function applyEdit(state: LabState, edit: LabEdit, direction: 'after' | 'before'): LabRow[] {
  const rows = state.rows.slice();
  for (const p of edit.patches) {
    const s = p[direction];
    rows[p.id] = { id: p.id, line: s.line, dropped: s.dropped };
  }
  return rows;
}

function commit(state: LabState, label: string, expiry: string, changes: Array<{ id: number; after: RowState }>): LabState {
  const patches: LabPatch[] = [];
  for (const c of changes) {
    const row = state.rows[c.id];
    if (!row) continue;
    const before = { line: row.line, dropped: row.dropped };
    if (before.dropped === c.after.dropped && sameLine(before.line, c.after.line)) continue;
    patches.push({ id: c.id, before, after: c.after });
  }
  if (patches.length === 0) return state;
  const edit: LabEdit = { label, expiry, patches };
  return {
    ...state,
    rows: applyEdit(state, edit, 'after'),
    undo: [...state.undo, edit],
    redo: [],
    version: state.version + 1,
    lastExpiry: expiry,
  };
}

/**
 * One price tick at a value: 0.05 below 3.00, 0.10 from 3.00 up (the index
 * option minimum increments). A nudge down never goes below 0.
 */
export function tickAt(value: number): number {
  return value < 3 ? 0.05 : 0.1;
}

export function nudgeValue(value: number | undefined, ticks: number): number {
  let v = value ?? 0;
  const step = ticks > 0 ? 1 : -1;
  for (let i = 0; i < Math.abs(ticks); i++) {
    // Going down across 3.00 uses the smaller tick below it.
    const t = step > 0 ? tickAt(v) : tickAt(v - 1e-9);
    v = Math.max(0, round(v + step * t));
  }
  return v;
}

const fmtStrike = (k: number) => (Number.isInteger(k) ? String(k) : k.toFixed(2));

export function labReducer(state: LabState, action: LabAction): LabState {
  switch (action.type) {
    case 'init':
      return initLab(action.sheet);
    case 'setCell': {
      const row = state.rows[action.id];
      if (!row) return state;
      if (action.value !== undefined && !Number.isFinite(action.value)) return state;
      const line = { ...row.line };
      if (action.value === undefined) delete line[action.field];
      else line[action.field] = action.value;
      return commit(state, `${row.line.expiry} K ${fmtStrike(row.line.strike)} ${action.field.replace('_', ' ')} → ${action.value ?? 'empty'}`, row.line.expiry, [
        { id: row.id, after: { line, dropped: row.dropped } },
      ]);
    }
    case 'nudge': {
      const row = state.rows[action.id];
      if (!row || row.dropped || action.ticks === 0) return state;
      const value = nudgeValue(row.line[action.field], action.ticks);
      const line = { ...row.line, [action.field]: value };
      const last = state.undo[state.undo.length - 1];
      const label = (ticks: number) => `${row.line.expiry} K ${fmtStrike(row.line.strike)} ${action.field.replace('_', ' ')} ${ticks > 0 ? '+' : ''}${ticks} tick${Math.abs(ticks) === 1 ? '' : 's'} → ${value}`;
      if (last?.nudge && last.nudge.id === action.id && last.nudge.field === action.field && state.redo.length === 0) {
        // Same cell again: one undo step holding the whole run of nudges.
        const ticks = last.nudge.ticks + action.ticks;
        const merged: LabEdit = {
          ...last,
          label: label(ticks),
          nudge: { id: action.id, field: action.field, ticks },
          patches: [{ id: row.id, before: last.patches[0].before, after: { line, dropped: false } }],
        };
        return {
          ...state,
          rows: applyEdit(state, merged, 'after'),
          undo: [...state.undo.slice(0, -1), merged],
          version: state.version + 1,
          lastExpiry: row.line.expiry,
        };
      }
      const next = commit(state, label(action.ticks), row.line.expiry, [{ id: row.id, after: { line, dropped: false } }]);
      if (next === state) return state;
      const edit = next.undo[next.undo.length - 1];
      return { ...next, undo: [...next.undo.slice(0, -1), { ...edit, nudge: { id: action.id, field: action.field, ticks: action.ticks } }] };
    }
    case 'preset': {
      if ('id' in action) {
        const row = state.rows[action.id];
        if (!row) return state;
        const line = action.preset === 'widen3' ? widenSpread(row.line, 3) : crossQuote(row.line);
        return commit(state, `${row.line.expiry} K ${fmtStrike(row.line.strike)}: ${PRESET_LABEL[action.preset]}`, row.line.expiry, [
          { id: row.id, after: { line, dropped: row.dropped } },
        ]);
      }
      const ids = state.rows.filter((r) => r.line.expiry === action.expiry).map((r) => r.id);
      const changes = ids.map((id) => {
        const r = state.rows[id];
        return action.preset === 'dropExpiry'
          ? { id, after: { line: r.line, dropped: true } }
          : { id, after: { line: scalePrices(r.line, 0.8), dropped: r.dropped } };
      });
      return commit(state, `${action.expiry}: ${PRESET_LABEL[action.preset]}`, action.expiry, changes);
    }
    case 'undo': {
      const edit = state.undo[state.undo.length - 1];
      if (!edit) return state;
      return {
        ...state,
        rows: applyEdit(state, edit, 'before'),
        undo: state.undo.slice(0, -1),
        redo: [...state.redo, edit],
        version: state.version + 1,
        lastExpiry: edit.expiry,
      };
    }
    case 'redo': {
      const edit = state.redo[state.redo.length - 1];
      if (!edit) return state;
      return {
        ...state,
        rows: applyEdit(state, edit, 'after'),
        undo: [...state.undo, edit],
        redo: state.redo.slice(0, -1),
        version: state.version + 1,
        lastExpiry: edit.expiry,
      };
    }
    case 'reset':
      // Back to the loaded sheet, as one undoable edit.
      return commit(
        state,
        'revert every edit',
        state.lastExpiry ?? '',
        state.rows.map((r) => ({ id: r.id, after: { line: state.original[r.id], dropped: false } })),
      );
  }
}

/** The edited sheet as the engine reads it (dropped lines left out). */
export function labSheet(base: OptionQuoteSheet, state: LabState): OptionQuoteSheet {
  return { ...base, quotes: state.rows.filter((r) => !r.dropped).map((r) => r.line) };
}

/** Lines that would be sent (dropped ones excluded). */
export const activeLines = (state: LabState) => state.rows.reduce((n, r) => n + (r.dropped ? 0 : 1), 0);

// --- auto mode -------------------------------------------------------------------

/** Auto mode only when the last whole run (forwards + calibrate + validate) took under this. */
export const AUTO_MAX_TOTAL_MS = 3000;
export const LAB_DEBOUNCE_MS = 600;

/**
 * Auto recalibration. The rule is the last TOTAL run time of this method on
 * this sheet (forwards + calibrate + validate, as the user waits for it):
 * under 3 s = auto, otherwise a manual Recalibrate button showing that time
 * (a 13.8k-line sheet sluggish under auto eSSVI, where
 * calibrate alone was fast but the whole run was not). Before any run of the
 * method: eSSVI runs once on its own (the first measurement and the diff
 * baseline), SVI waits for a manual run; Andreasen-Huge is always manual.
 */
export function autoAllowed(method: FitMethod, lastTotalMs: number | null): boolean {
  if (method === 'AndreasenHuge') return false;
  if (lastTotalMs === null) return method === 'Ssvi';
  return lastTotalMs < AUTO_MAX_TOTAL_MS;
}

// --- diff of two runs ----------------------------------------------------------------

export interface ParamRow {
  expiry: string;
  before?: Record<string, number>;
  after?: Record<string, number>;
  /** Largest |after − before| over the parameters both runs have. */
  maxAbsChange: number | null;
}

function paramsOf(e: CalibrateResult['expiries'][number]): Record<string, number> | undefined {
  const raw = (e.svi ?? e.ssvi) as Record<string, unknown> | undefined;
  if (!raw) return undefined;
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw)) if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Per-expiry fitted parameters (SVI / eSSVI slices) before and after; empty for a grid method. */
/**
 * A slice counts as changed when a parameter moves by at least half the
 * diff table's last shown digit (5 decimals): a global fit (eSSVI) moves every
 * slice by float noise (~1e-12) on any edit, which is not a change to report.
 */
export const PARAM_CHANGE_EPS = 5e-6;

export function paramChanged(row: ParamRow): boolean {
  return row.maxAbsChange === null || row.maxAbsChange >= PARAM_CHANGE_EPS;
}

export function paramDiff(before: CalibrateResult, after: CalibrateResult): ParamRow[] {
  const b = new Map(before.expiries.map((e) => [e.expiry, paramsOf(e)]));
  const a = new Map(after.expiries.map((e) => [e.expiry, paramsOf(e)]));
  const expiries = Array.from(new Set([...b.keys(), ...a.keys()])).sort();
  const rows: ParamRow[] = [];
  for (const expiry of expiries) {
    const pb = b.get(expiry);
    const pa = a.get(expiry);
    if (!pb && !pa) continue;
    let max: number | null = null;
    if (pb && pa) {
      for (const k of Object.keys(pa)) {
        if (pb[k] === undefined) continue;
        const d = Math.abs(pa[k] - pb[k]);
        max = max === null ? d : Math.max(max, d);
      }
    }
    rows.push({ expiry, before: pb, after: pa, maxAbsChange: max });
  }
  return rows;
}

export interface GridDelta {
  maxAbs: number;
  expiry: string;
  strike: number;
  before: number;
  after: number;
}

/**
 * Largest |Δvol| between the two returned grids (same strikes and expiries
 * only; otherwise a reason). Vols in decimal, as returned.
 */
export function gridMaxDelta(before: CalibrateResult, after: CalibrateResult): GridDelta | { reason: string } {
  const sb = gridSmiles(before);
  const sa = gridSmiles(after);
  if (sb.length === 0 || sa.length === 0) return { reason: 'no returned grid' };
  if (sb.length !== sa.length || sb.some((s, i) => s.expiry !== sa[i].expiry || s.strikes.length !== sa[i].strikes.length || s.strikes.some((k, j) => k !== sa[i].strikes[j]))) {
    return { reason: 'the two grids have different strikes or expiries' };
  }
  let best: GridDelta | null = null;
  sb.forEach((s, i) => {
    s.vols.forEach((v, j) => {
      const w = sa[i].vols[j];
      if (!Number.isFinite(v) || !Number.isFinite(w)) return;
      const d = Math.abs(w - v);
      if (!best || d > best.maxAbs) best = { maxAbs: d, expiry: s.expiry, strike: s.strikes[j], before: v, after: w };
    });
  });
  return best ?? { reason: 'no comparable grid point' };
}

export interface SpreadMove {
  key: string;
  expiry: string;
  strike: number;
  optionType: string;
  before?: FitQuote;
  after?: FitQuote;
  direction: 'in' | 'out';
}

const quoteKey = (q: FitQuote) => `${q.expiry}|${q.strike}|${q.option_type ?? ''}`;

/** Quotes whose model price moved inside / outside the bid-ask between two validate runs (quotes in both). */
export function spreadMoves(before: FitQuote[] | undefined, after: FitQuote[] | undefined): { movedIn: SpreadMove[]; movedOut: SpreadMove[]; onlyBefore: number; onlyAfter: number } {
  const b = new Map((before ?? []).map((q) => [quoteKey(q), q]));
  const a = new Map((after ?? []).map((q) => [quoteKey(q), q]));
  const movedIn: SpreadMove[] = [];
  const movedOut: SpreadMove[] = [];
  let onlyAfter = 0;
  for (const [k, qa] of a) {
    const qb = b.get(k);
    if (!qb) {
      onlyAfter++;
      continue;
    }
    if (qb.inside_spread === undefined || qa.inside_spread === undefined || qb.inside_spread === qa.inside_spread) continue;
    const m: SpreadMove = { key: k, expiry: qa.expiry, strike: qa.strike, optionType: qa.option_type ?? '', before: qb, after: qa, direction: qa.inside_spread ? 'in' : 'out' };
    (qa.inside_spread ? movedIn : movedOut).push(m);
  }
  const onlyBefore = Array.from(b.keys()).filter((k) => !a.has(k)).length;
  const order = (x: SpreadMove, y: SpreadMove) => x.expiry.localeCompare(y.expiry) || x.strike - y.strike;
  return { movedIn: movedIn.sort(order), movedOut: movedOut.sort(order), onlyBefore, onlyAfter };
}

/** Model vol of one expiry by strike (one value per strike: calls and puts share the surface). */
export function modelSmile(quotes: FitQuote[] | undefined, expiry: string): { strikes: number[]; vols: number[] } {
  const by = new Map<number, number>();
  for (const q of quotes ?? []) {
    if (q.expiry !== expiry || q.model_vol === undefined || by.has(q.strike)) continue;
    by.set(q.strike, q.model_vol);
  }
  const strikes = Array.from(by.keys()).sort((x, y) => x - y);
  return { strikes, vols: strikes.map((k) => by.get(k) as number) };
}

/** Market mid vols of one expiry (as the engine implied them), inside / outside the spread. */
export function marketPoints(quotes: FitQuote[] | undefined, expiry: string) {
  const qs = (quotes ?? []).filter((q) => q.expiry === expiry && q.market_vol !== undefined).sort((x, y) => x.strike - y.strike);
  return {
    inside: qs.filter((q) => q.inside_spread !== false),
    outside: qs.filter((q) => q.inside_spread === false),
  };
}

/**
 * The grid row a click on the surface points to: on `expiry`, the line whose
 * strike is nearest `strike` (live rows before dropped ones; ties: the lower
 * strike). Null when the expiry has no row or the strike is not a number.
 */
export function nearestRow(rows: LabRow[], expiry: string, strike: number | null): LabRow | null {
  let best: LabRow | null = null;
  const k = strike !== null && Number.isFinite(strike) ? strike : null;
  for (const r of rows) {
    if (r.line.expiry !== expiry) continue;
    if (!best) {
      best = r;
      continue;
    }
    if (best.dropped !== r.dropped) {
      if (best.dropped) best = r;
      continue;
    }
    if (k === null) continue;
    const d = Math.abs(r.line.strike - k);
    const bd = Math.abs(best.line.strike - k);
    if (d < bd || (d === bd && r.line.strike < best.line.strike)) best = r;
  }
  return best;
}
