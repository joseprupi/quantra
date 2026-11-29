// The market every step reads besides the sheet: the discounting curve and
// the dividend curve (saved app curves, resolved server-side like pricing;
// preselected from a saved sheet's `discount_curve_id` / `dividend_curve_id`),
// the currency and the engine's quote filter (the spot override is set with
// the sheet). Curves dated after the sheet's as-of are offered greyed, with
// the reason, and a selected one blocks the engine calls.
import { formStyles } from '../../../../components/ui/formStyles';
import { normalizeIndexDefForApi } from '../../../../lib/api-normalizers';
import { indexStore, storedToRateIndexDef } from '../../../../lib/storage/indices';
import { collectIndexRefIds, type Curve } from '../../../../lib/types';
import CurveSelect, { curveDateProblem } from './CurveSelect';
import type { IndexInputBody } from './equityVolApi';
import type { QuoteFilter } from './types';
import { FIELD_GRID, FIELD_LABEL, Field } from './ui';

export interface MarketState {
  discountingCurveId: string;
  /** Saved dividend curve; '' = the implied one from Fit forwards. */
  dividendCurveId: string;
  currency: string;
  filter: { max_relative_spread: string; min_quotes_per_expiry: string; moneyness_window: string };
}

export const EMPTY_MARKET: MarketState = {
  discountingCurveId: '',
  dividendCurveId: '',
  currency: 'USD',
  filter: { max_relative_spread: '', min_quotes_per_expiry: '', moneyness_window: '' },
};

const num = (s: string): number | undefined => {
  if (s.trim() === '') return undefined;
  const v = Number(s);
  return Number.isFinite(v) ? v : undefined;
};

export function marketFilter(m: MarketState): QuoteFilter {
  return {
    max_relative_spread: num(m.filter.max_relative_spread),
    min_quotes_per_expiry: num(m.filter.min_quotes_per_expiry),
    moneyness_window: num(m.filter.moneyness_window),
  };
}

/** Index definitions the curve's helpers reference (engine shape), from the index store. */
export async function curveIndices(curve: Curve | undefined): Promise<IndexInputBody[]> {
  if (!curve) return [];
  const ids = Array.from(new Set(collectIndexRefIds(curve.points || []).filter(Boolean)));
  if (ids.length === 0) return [];
  const stored = await indexStore.getAll();
  return stored
    .filter((i) => ids.includes(i.id))
    .map((i) => storedToRateIndexDef(i))
    .filter((d): d is NonNullable<typeof d> => !!d)
    .map((d) => normalizeIndexDefForApi(d) as IndexInputBody);
}

/** The filter fields a saved sheet asks for (blank = engine default). */
export function sheetFilterFields(filter: QuoteFilter | null | undefined): MarketState['filter'] {
  const f = (v: number | undefined) => (typeof v === 'number' && Number.isFinite(v) ? String(v) : '');
  return {
    max_relative_spread: f(filter?.max_relative_spread),
    min_quotes_per_expiry: f(filter?.min_quotes_per_expiry),
    moneyness_window: f(filter?.moneyness_window),
  };
}

/** The saved curves the market fields offer (any role but inflation, with points). */
export function marketCurves(all: Curve[]): Curve[] {
  return all.filter((c) => (c.points?.length ?? 0) > 0 && c.role !== 'inflation');
}

const SHEET_AS_OF = "the sheet's as-of";

/** Why the selected discounting / dividend curve cannot be used with the sheet (null = it can). */
export function marketCurveProblems(curves: Curve[], m: MarketState, asOf: string | undefined): { discount: string | null; dividend: string | null } {
  const find = (id: string) => (id ? curves.find((c) => c.id === id) : undefined);
  return {
    discount: curveDateProblem(find(m.discountingCurveId), asOf, SHEET_AS_OF),
    dividend: curveDateProblem(find(m.dividendCurveId), asOf, SHEET_AS_OF),
  };
}

export default function MarketFields({
  value,
  onChange,
  asOf,
  curves,
}: {
  value: MarketState;
  onChange: (next: MarketState) => void;
  asOf?: string;
  /** Saved curves to choose from (`marketCurves`). */
  curves: Curve[];
}) {
  const inputClass = formStyles.input;
  const set = (patch: Partial<MarketState>) => onChange({ ...value, ...patch });
  const setFilter = (k: keyof MarketState['filter'], v: string) => onChange({ ...value, filter: { ...value.filter, [k]: v } });
  const selected = curves.find((c) => c.id === value.discountingCurveId);
  return (
    <div className={`${FIELD_GRID} border border-line rounded-lg p-3 bg-surface`} data-testid="eq-market">
      <div className="min-w-0 sm:col-span-2">
        <CurveSelect
          label="Discounting curve"
          curves={curves}
          value={value.discountingCurveId}
          onChange={(id) => set({ discountingCurveId: id })}
          asOf={asOf}
          asOfLabel={SHEET_AS_OF}
          testId="eq-discount-curve"
          labelClassName={FIELD_LABEL}
        />
        {selected && asOf && selected.reference_date && selected.reference_date < asOf && (
          <p className="text-[11px] text-warn mt-1">Curve reference date {selected.reference_date} is before the sheet date {asOf}.</p>
        )}
      </div>
      <div className="min-w-0 sm:col-span-2">
        <CurveSelect
          label="Dividend curve"
          curves={curves}
          value={value.dividendCurveId}
          onChange={(id) => set({ dividendCurveId: id })}
          asOf={asOf}
          asOfLabel={SHEET_AS_OF}
          emptyLabel="Implied from the quotes (Fit forwards)"
          testId="eq-dividend-curve"
          labelClassName={FIELD_LABEL}
        />
      </div>
      <Field label="Currency">
        <input className={inputClass} value={value.currency} onChange={(e) => set({ currency: e.target.value.toUpperCase() })} maxLength={3} />
      </Field>
      <Field label="Max relative spread">
        <input className={inputClass} value={value.filter.max_relative_spread} onChange={(e) => setFilter('max_relative_spread', e.target.value)} placeholder="engine default" />
      </Field>
      <Field label="Min quotes / expiry">
        <input className={inputClass} value={value.filter.min_quotes_per_expiry} onChange={(e) => setFilter('min_quotes_per_expiry', e.target.value)} placeholder="engine default" />
      </Field>
      <Field label="Moneyness window">
        <input className={inputClass} value={value.filter.moneyness_window} onChange={(e) => setFilter('moneyness_window', e.target.value)} placeholder="engine default" />
      </Field>
    </div>
  );
}
