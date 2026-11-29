import type { EntityOwner } from '../types';
// Backend-backed credit-curve store.
//
// `app.credit_curves` is the single source of truth (scalar columns `name` /
// `reference_entity` / `currency` / `seniority` / `source` / `recovery_rate`;
// `points` / `flat_hazard_rate` ride in the JSONB `body`). Local business ids
// stay the entity key (curve sets carry `credit_curve_ids`) and map onto the
// backend row via the shared cache. NO localStorage.
import { TimeUnit } from '../types';
import { creditCurves as creditCurvesApi } from '../api/crud';
import { createBackendEntityCache } from './backendEntityCache';

// 'quote_book' survives only so legacy stored rows still load: quote-backed
// credit points cannot be priced (the backend rejects them) and the editor no
// longer offers the source. See resolveCreditCurve.
export type CreditCurveSource = 'flat' | 'manual' | 'quote_book';

export interface CreditCurvePoint {
  tenor_number: number;
  tenor_time_unit: TimeUnit;
  spread?: number;
  quote_id?: string;
}

export interface CreditCurveSpec {
  id: string;
  name?: string;
  reference_entity?: string;
  currency?: string;
  seniority?: string;
  source: CreditCurveSource;
  recovery_rate: number;
  flat_hazard_rate?: number;
  points?: CreditCurvePoint[];
  /** Set on a credit curve a saved trade made for its own pricing. */
  owner?: EntityOwner;
  createdAt?: string;
  updatedAt?: string;
}

export interface ResolvedCreditCurve {
  recovery_rate: number;
  flat_hazard_rate?: number;
  quotes?: Array<{
    tenor_number: number;
    tenor_time_unit: TimeUnit;
    quote_type: 'ParSpread';
    quote_id?: string;
    quoted_par_spread: number;
  }>;
}

const cache = createBackendEntityCache<CreditCurveSpec, any>({
  client: creditCurvesApi as any,
  fromApi(row) {
    const body = (row.body ?? {}) as Record<string, any>;
    return {
      id: body.local_id ?? row.name,
      name: row.name,
      reference_entity: row.reference_entity ?? undefined,
      currency: row.currency ?? undefined,
      seniority: row.seniority ?? undefined,
      source: (row.source as CreditCurveSource) || 'manual',
      recovery_rate: row.recovery_rate ?? 0.4,
      ...(body.flat_hazard_rate !== undefined ? { flat_hazard_rate: body.flat_hazard_rate } : {}),
      points: Array.isArray(body.points) ? body.points : [],
      ...(body.owner && typeof body.owner === 'object' ? { owner: body.owner } : {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  },
  toApi(curve) {
    return {
      name: curve.name || curve.id,
      reference_entity: curve.reference_entity ?? null,
      currency: curve.currency ?? null,
      seniority: curve.seniority ?? null,
      source: curve.source,
      recovery_rate: curve.recovery_rate,
      body: {
        points: curve.points ?? [],
        ...(curve.flat_hazard_rate !== undefined
          ? { flat_hazard_rate: curve.flat_hazard_rate }
          : {}),
        local_id: curve.id,
        ...(curve.owner ? { owner: curve.owner } : {}),
      },
    };
  },
  localId(curve) {
    return curve.id;
  },
});

export const refreshCreditCurves = (): Promise<CreditCurveSpec[]> => cache.refresh();
export const ensureCreditCurvesLoaded = (): Promise<CreditCurveSpec[]> => cache.ensureLoaded();

/** Synchronous cache read (empty before the bootstrap preload). */
export function getCreditCurves(): CreditCurveSpec[] {
  return cache.getAll();
}

export function getCreditCurveById(id: string): CreditCurveSpec | null {
  return cache.getById(id);
}

/** Server row id of a credit curve (the editor's URL key). */
export function creditCurveUuid(id: string): string | undefined {
  return cache.uuidOf(id);
}

export function getCreditCurveByUuid(uuid: string): CreditCurveSpec | null {
  return cache.getByUuid(uuid);
}

/** Undo a delete (by server row id). */
export async function restoreCreditCurve(uuid: string): Promise<void> {
  await cache.restore(uuid);
}

export async function saveCreditCurve(curve: CreditCurveSpec): Promise<CreditCurveSpec> {
  const now = new Date().toISOString();
  return cache.save({
    ...curve,
    createdAt: curve.createdAt || now,
    updatedAt: now,
  });
}

export async function deleteCreditCurve(id: string): Promise<void> {
  await cache.remove(id);
}

/** Deletes every credit curve the caller owns (honest backend semantics). */
export async function clearCreditCurves(): Promise<void> {
  await cache.ensureLoaded();
  await cache.removeAll();
}

/** Thrown when a stored credit curve cannot be priced as stored. */
export class CreditCurveNotPriceableError extends Error {}

/**
 * Credit curve → numeric pricing input. Never reads browser storage: points
 * must carry explicit spreads. A legacy `quote_book` curve (quote ids only)
 * raises an actionable error instead of pricing on whatever a browser cached.
 */
export function resolveCreditCurve(spec: CreditCurveSpec, _asOfDate?: string): ResolvedCreditCurve {
  const recovery_rate = spec.recovery_rate;
  if (spec.source === 'flat') {
    return {
      recovery_rate,
      flat_hazard_rate: spec.flat_hazard_rate ?? 0.0,
    };
  }

  const points = spec.points || [];
  if (points.length === 0) {
    return { recovery_rate, quotes: [] };
  }

  if (spec.source === 'quote_book' && points.some(p => typeof p.spread !== 'number' || Number.isNaN(p.spread))) {
    throw new CreditCurveNotPriceableError(
      `Credit curve "${spec.name || spec.id}" references quote ids (Quote Book source), which cannot be priced: `
      + 'credit curves need explicit par spreads. Open it under Curves → Credit, enter the spreads (Manual) and save.',
    );
  }

  const quotes = points
    .map(p => {
      const spread = p.spread;
      if (spread === undefined || spread === null || Number.isNaN(spread)) return null;
      return {
        tenor_number: p.tenor_number,
        tenor_time_unit: p.tenor_time_unit,
        quote_type: 'ParSpread' as const,
        ...(p.quote_id ? { quote_id: p.quote_id } : {}),
        quoted_par_spread: spread,
      };
    })
    .filter((v): v is {
      tenor_number: number;
      tenor_time_unit: TimeUnit;
      quote_type: 'ParSpread';
      quote_id?: string;
      quoted_par_spread: number;
    } => v !== null);

  return { recovery_rate, quotes };
}
