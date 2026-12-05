// Date coherence between a pricing As-Of and the dated market entities a
// request uses (curves, curve sets, vol surfaces).
//
// One rule, used by every picker and every product page:
//   - an entity dated AFTER the As-Of cannot serve it (the backend answers a
//     typed 422 `pricing_as_of_before_curve_date`); the portal says so before
//     calling price and offers to move the As-Of;
//   - an entity holding INLINE rates dated more than a year BEFORE the As-Of
//     still prices (the helpers are built from its own date), but the user is
//     told: a soft note, never a block.
import { isValueCurvePoint } from './types';
import type { AnyCurvePoint, Curve, CurveSet } from './types';

/** Why an entity dated `ref` cannot serve `asOf` (null = it can). `asOfLabel` names the date ("the As-Of", "today"). */
export function dateProblem(
  ref: string | undefined | null,
  asOf: string | undefined,
  asOfLabel: string,
  opts: { requireDate?: boolean } = {},
): string | null {
  if (!ref) return opts.requireDate ? 'no reference date' : null;
  if (asOf && ref > asOf) return `dated ${ref}, after ${asOfLabel} ${asOf}`;
  return null;
}

export interface DatedChoices<T> {
  /** Items the as-of can use (dated on or before it; or undated when allowed), in the given order. */
  usable: T[];
  /** Items that cannot serve the as-of, each with the reason, in the given order. */
  unusable: Array<{ item: T; reason: string }>;
}

/** Split items by the date rule: usable first, the others with their reason. */
export function partitionByDate<T>(
  items: T[],
  dateOf: (item: T) => string | undefined | null,
  asOf: string | undefined,
  asOfLabel: string,
  opts: { requireDate?: boolean } = {},
): DatedChoices<T> {
  const usable: T[] = [];
  const unusable: DatedChoices<T>['unusable'] = [];
  for (const item of items) {
    const reason = dateProblem(dateOf(item), asOf, asOfLabel, opts);
    if (reason) unusable.push({ item, reason });
    else usable.push(item);
  }
  return { usable, unusable };
}

/** `name · date` (date omitted when unknown). */
export function withDate(name: string, date: string | undefined | null): string {
  return date ? `${name} · ${date}` : name;
}

// ---------------------------------------------------------------------------
// Pre-flight check for a pricing request
// ---------------------------------------------------------------------------

export type DatedEntityKind = 'curve' | 'curve set' | 'vol surface' | 'commodity curve' | 'spot price';

export interface DatedEntity {
  kind: DatedEntityKind;
  /** Display name (falls back to the id). */
  name: string;
  date?: string | null;
  /** True when the entity carries literal rates (not market-data references). */
  inlineRates?: boolean;
  /**
   * The API anchors this content at the pricing As-Of (curves bootstrapped
   * from instruments or from tenor-based values, curve sets): its stored date
   * never blocks pricing on another day.
   */
  anchorsAtAsOf?: boolean;
  /** The API prices this content only at its own date (commodity curves, spot prices): any other As-Of is held. */
  exactDate?: boolean;
}

export interface PricingDateCheck {
  /** Entities dated after the As-Of: pricing is held until the user decides. */
  after: Array<DatedEntity & { date: string }>;
  /** Inline-rate entities dated more than a year before the As-Of (note only). */
  stale: Array<DatedEntity & { date: string }>;
  /** Entities that price only at their own date, dated BEFORE the As-Of (held like `after`). */
  mismatch?: Array<DatedEntity & { date: string }>;
  /**
   * Entities the API anchors at the As-Of (tenor-based curves, curve sets)
   * but dated AFTER it: pricing is allowed, the user is warned first
   * (the curve is rebuilt at the As-Of, not at its own date).
   */
  anchoredAfter?: Array<DatedEntity & { date: string }>;
  /** The As-Of that clears every `after` entry (the latest of their dates), or null. */
  suggestedAsOf: string | null;
}

/** `iso` minus one calendar year (Feb 29 → Feb 28). */
function oneYearBefore(iso: string): string {
  const [y, m, d] = iso.split('-').map(Number);
  if (!y || !m || !d) return '';
  const day = m === 2 && d === 29 ? 28 : d;
  return `${String(y - 1).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

const ISO = /^\d{4}-\d{2}-\d{2}$/;

/** Compare the As-Of with every entity date (entities without a date are skipped; duplicates by kind+name collapse). */
export function checkPricingDates(asOf: string | undefined, entities: Array<DatedEntity | null | undefined>): PricingDateCheck {
  const empty: PricingDateCheck = { after: [], stale: [], suggestedAsOf: null };
  if (!asOf || !ISO.test(asOf)) return empty;
  const yearBefore = oneYearBefore(asOf);
  const seen = new Set<string>();
  const after: PricingDateCheck['after'] = [];
  const stale: PricingDateCheck['stale'] = [];
  const mismatch: Array<DatedEntity & { date: string }> = [];
  const anchoredAfter: Array<DatedEntity & { date: string }> = [];
  for (const e of entities) {
    if (!e || !e.date || !ISO.test(e.date)) continue;
    const key = `${e.kind}\u0000${e.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const dated = { ...e, date: e.date };
    if (e.date > asOf && !e.anchorsAtAsOf) after.push(dated);
    else if (e.date > asOf) anchoredAfter.push(dated);
    else if (e.exactDate && e.date < asOf) mismatch.push(dated);
    else if (e.inlineRates && e.date < yearBefore) stale.push(dated);
  }
  // An entity pinned to its own date is cleared only by that date.
  const pinned = [...after, ...mismatch].filter((e) => e.exactDate).map((e) => e.date);
  const suggestedAsOf = pinned.length
    ? new Set(pinned).size === 1
      ? pinned[0]
      : null
    : after.length
      ? after.map((e) => e.date).sort().reverse()[0]
      : null;
  const out: PricingDateCheck = { after, stale, suggestedAsOf };
  if (mismatch.length) out.mismatch = mismatch;
  if (anchoredAfter.length) out.anchoredAfter = anchoredAfter;
  return out;
}

function pointHasInlineValue(p: AnyCurvePoint | { point?: Record<string, unknown> } | undefined): boolean {
  const inner = (p as { point?: Record<string, unknown> } | undefined)?.point;
  if (!inner) return false;
  return !inner.quote_id;
}

/** True when any curve point (or inflation helper) carries a literal value rather than a quote reference. */
export function curveHasInlineRates(curve: Pick<Curve, 'points' | 'inflation_curve'>): boolean {
  const pts = [...(curve.points ?? []), ...((curve.inflation_curve?.points ?? []) as unknown as AnyCurvePoint[])];
  return pts.some((p) => pointHasInlineValue(p));
}

export function curveEntity(curve: Curve | null | undefined): DatedEntity | null {
  if (!curve) return null;
  return {
    kind: 'curve',
    name: curve.name || curve.id,
    date: curve.reference_date,
    inlineRates: curveHasInlineRates(curve),
    anchorsAtAsOf: !curveHasDatedPoints(curve),
  };
}

/** True when the curve holds values pinned to calendar dates (they must match the As-Of). */
function curveHasDatedPoints(curve: Curve): boolean {
  return (curve.points ?? []).some(p => {
    const point = (p as { point?: Record<string, unknown> }).point;
    return isValueCurvePoint(p as never) && !!point && typeof point.date === 'string';
  });
}

export function curveSetEntity(cs: CurveSet | null | undefined): DatedEntity | null {
  if (!cs) return null;
  return { kind: 'curve set', name: cs.name || cs.id, date: cs.as_of_date, anchorsAtAsOf: true };
}

export function volSurfaceEntity(
  vs: { id: string; name?: string; base?: { reference_date?: string } } | null | undefined,
): DatedEntity | null {
  if (!vs) return null;
  return { kind: 'vol surface', name: vs.name || vs.id, date: vs.base?.reference_date };
}
