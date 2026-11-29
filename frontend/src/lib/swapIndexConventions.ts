/**
 * Swap-index conventions for the vol tools (`pricing.swap_indices[]`).
 *
 * The orchestrator honours every swap-index leg convention the portal sends
 * (`SwapIndexInput`: fixed_leg / float_leg with `fixed_*` / `float_*` keys).
 * Before this module the portal hardcoded the fixed leg as Annual / 30-360 and
 * (on the Models page) every calendar as TARGET, so a USD or GBP swaption
 * surface was sampled / calibrated on EUR conventions.
 *
 * Defaults now come from the selected float index (calendar, fixing days,
 * tenor, day counter) plus the currency's swap-market fixed-leg convention,
 * taken from QuantLib's standard swap indices (ql/indexes/swap/*.cpp at the
 * engine's QuantLib pin). The user can edit every field where a swap index is
 * configured; `swapIndexConventionProblems` lists the engine's restrictions for
 * Hull-White calibration and SABR calibration so the UI can block them with an
 * explanation instead of a server round trip.
 */
import type { components } from './api/_generated/orchestrator';
import type { IndexDef, Period } from './types';

export type SwapIndexInput = components['schemas']['SwapIndexInput'];

export type SwapIndexKind = 'IborSwapIndex' | 'OisSwapIndex';

/** Every convention of a swap index, flat (the editor's model). */
export interface SwapIndexConventions {
  kind: SwapIndexKind;
  spot_days: number;
  calendar: string;
  business_day_convention: string;
  end_of_month: boolean;
  fixed_frequency: string;
  fixed_day_counter: string;
  fixed_calendar: string;
  fixed_bdc: string;
  fixed_term_bdc: string;
  fixed_date_rule: string;
  fixed_eom: boolean;
  float_tenor: Period;
  float_calendar: string;
  float_bdc: string;
  float_term_bdc: string;
  float_date_rule: string;
  float_eom: boolean;
}

export interface MarketSwapIndexConventions {
  conventions: SwapIndexConventions;
  /** Where the fixed-leg convention comes from (shown next to the editor). */
  source: string;
}

interface FixedLegMarket {
  frequency: string;
  dayCounter: string;
  source: string;
}

// Fixed-leg conventions of the IBOR swap indices QuantLib ships
// (ql/indexes/swap/{euribor,usdlibor,gbplibor,jpylibor,chflibor}swap.cpp).
const IBOR_FIXED_LEG_BY_CCY: Record<string, FixedLegMarket> = {
  EUR: { frequency: 'Annual', dayCounter: 'Thirty360', source: 'EUR swap market: fixed leg annual 30/360 (QuantLib EuriborSwapIsdaFixA)' },
  USD: { frequency: 'Semiannual', dayCounter: 'Thirty360', source: 'USD swap market: fixed leg semiannual 30/360 (QuantLib UsdLiborSwapIsdaFixAm)' },
  GBP: { frequency: 'Semiannual', dayCounter: 'Actual365Fixed', source: 'GBP swap market: fixed leg semiannual Act/365F (QuantLib GbpLiborSwapIsdaFix, tenors above 1Y)' },
  JPY: { frequency: 'Semiannual', dayCounter: 'ActualActualISDA', source: 'JPY swap market: fixed leg semiannual Act/Act ISDA (QuantLib JpyLiborSwapIsdaFixAm)' },
  CHF: { frequency: 'Annual', dayCounter: 'Thirty360', source: 'CHF swap market: fixed leg annual 30/360 (QuantLib ChfLiborSwapIsdaFix)' },
};

function indexTenor(index: IndexDef | undefined): Period {
  if (index?.tenor && Number.isFinite(index.tenor.n)) return { n: index.tenor.n, unit: index.tenor.unit };
  if (index?.tenor_number && index.tenor_time_unit) return { n: index.tenor_number, unit: index.tenor_time_unit };
  return { n: 6, unit: 'Months' };
}

/**
 * Market-default conventions for a swap index on `index`.
 *
 * Calendars of both legs = the index fixing calendar (the engine's Hull-White
 * calibration requires it), spot days = the index fixing days, schedule rule
 * Forward / ModifiedFollowing / no end-of-month. The fixed leg follows the
 * currency's swap market (IBOR) or QuantLib's OvernightIndexedSwapIndex
 * (overnight: annual, the overnight index day counter).
 */
export function marketSwapIndexConventions(index: IndexDef | undefined): MarketSwapIndexConventions {
  const overnight = index?.index_type === 'Overnight';
  const calendar = index?.calendar || 'TARGET';
  const bdc = index?.business_day_convention || 'ModifiedFollowing';
  const ccy = (index?.currency || '').toUpperCase();
  let fixed: FixedLegMarket;
  if (overnight) {
    fixed = {
      frequency: 'Annual',
      dayCounter: index?.day_counter || 'Actual360',
      source: `${ccy || 'OIS'} OIS market: fixed leg annual, ${index?.day_counter || 'Actual360'} (the overnight index day counter, QuantLib OvernightIndexedSwapIndex)`,
    };
  } else if (IBOR_FIXED_LEG_BY_CCY[ccy]) {
    fixed = IBOR_FIXED_LEG_BY_CCY[ccy];
  } else {
    fixed = {
      frequency: 'Annual',
      dayCounter: 'Thirty360',
      source: index
        ? `No swap-market convention on file for ${ccy || 'this currency'}: fixed leg defaulted to annual 30/360. Check and edit.`
        : 'No float index selected: fixed leg defaulted to annual 30/360.',
    };
  }
  return {
    conventions: {
      kind: overnight ? 'OisSwapIndex' : 'IborSwapIndex',
      spot_days: Number.isFinite(index?.fixing_days) ? (index?.fixing_days as number) : 2,
      calendar,
      business_day_convention: bdc,
      end_of_month: false,
      fixed_frequency: fixed.frequency,
      fixed_day_counter: fixed.dayCounter,
      fixed_calendar: calendar,
      fixed_bdc: 'ModifiedFollowing',
      fixed_term_bdc: 'ModifiedFollowing',
      fixed_date_rule: 'Forward',
      fixed_eom: false,
      float_tenor: overnight ? { n: 1, unit: 'Days' } : indexTenor(index),
      float_calendar: calendar,
      float_bdc: bdc,
      float_term_bdc: bdc,
      float_date_rule: 'Forward',
      float_eom: false,
    },
    source: fixed.source,
  };
}

/** The `pricing.swap_indices[]` entry for these conventions. */
export function toSwapIndexInput(id: string, floatIndexId: string, c: SwapIndexConventions): SwapIndexInput {
  return {
    id,
    kind: c.kind,
    float_index_id: floatIndexId,
    spot_days: c.spot_days,
    calendar: c.calendar,
    business_day_convention: c.business_day_convention,
    end_of_month: c.end_of_month,
    fixed_leg: {
      fixed_frequency: c.fixed_frequency,
      fixed_day_counter: c.fixed_day_counter,
      fixed_calendar: c.fixed_calendar,
      fixed_bdc: c.fixed_bdc,
      fixed_term_bdc: c.fixed_term_bdc,
      fixed_date_rule: c.fixed_date_rule,
      fixed_eom: c.fixed_eom,
    },
    float_leg: {
      float_tenor: { n: c.float_tenor.n, unit: c.float_tenor.unit as 'Days' | 'Weeks' | 'Months' | 'Years' },
      float_calendar: c.float_calendar,
      float_bdc: c.float_bdc,
      float_term_bdc: c.float_term_bdc,
      float_date_rule: c.float_date_rule,
      float_eom: c.float_eom,
    },
  };
}

/** Read a stored `SwapIndexInput` back into editor conventions (missing keys from `fallback`). */
export function fromSwapIndexInput(input: SwapIndexInput | undefined, fallback: SwapIndexConventions): SwapIndexConventions {
  if (!input) return fallback;
  const str = (v: unknown, d: string) => (typeof v === 'string' && v ? v : d);
  const bool = (v: unknown, d: boolean) => (typeof v === 'boolean' ? v : d);
  const fx = input.fixed_leg || {};
  const fl = input.float_leg || {};
  const tenor = fl.float_tenor;
  return {
    kind: input.kind === 'OisSwapIndex' || input.kind === 'IborSwapIndex' ? input.kind : fallback.kind,
    spot_days: typeof input.spot_days === 'number' ? input.spot_days : fallback.spot_days,
    calendar: str(input.calendar, fallback.calendar),
    business_day_convention: str(input.business_day_convention, fallback.business_day_convention),
    end_of_month: bool(input.end_of_month, fallback.end_of_month),
    fixed_frequency: str(fx.fixed_frequency, fallback.fixed_frequency),
    fixed_day_counter: str(fx.fixed_day_counter, fallback.fixed_day_counter),
    fixed_calendar: str(fx.fixed_calendar, fallback.fixed_calendar),
    fixed_bdc: str(fx.fixed_bdc, fallback.fixed_bdc),
    fixed_term_bdc: str(fx.fixed_term_bdc, fallback.fixed_term_bdc),
    fixed_date_rule: str(fx.fixed_date_rule, fallback.fixed_date_rule),
    fixed_eom: bool(fx.fixed_eom, fallback.fixed_eom),
    float_tenor: tenor && typeof tenor.n === 'number' ? { n: tenor.n, unit: tenor.unit || 'Years' } : fallback.float_tenor,
    float_calendar: str(fl.float_calendar, fallback.float_calendar),
    float_bdc: str(fl.float_bdc, fallback.float_bdc),
    float_term_bdc: str(fl.float_term_bdc, fallback.float_term_bdc),
    float_date_rule: str(fl.float_date_rule, fallback.float_date_rule),
    float_eom: bool(fl.float_eom, fallback.float_eom),
  };
}

export type SwapIndexPurpose = 'sample' | 'hullWhite' | 'sabrCalibrate';

/**
 * Engine restrictions on a swap index for `purpose`, as human sentences.
 * Empty array = the engine accepts these conventions.
 *
 * - Hull-White calibration (engine model calibration): IBOR swap
 *   index only; fixed leg Forward / ModifiedFollowing / ModifiedFollowing
 *   termination / no end-of-month; fixed and float calendars equal to the
 *   IBOR index fixing calendar.
 * - SABR calibration rejects OIS swap indices.
 */
export function swapIndexConventionProblems(
  c: SwapIndexConventions,
  floatIndex: IndexDef | undefined,
  purpose: SwapIndexPurpose,
): string[] {
  const problems: string[] = [];
  const indexName = floatIndex?.id || 'the float index';
  if (purpose === 'sabrCalibrate' && c.kind === 'OisSwapIndex') {
    problems.push(
      `SABR calibration does not accept an OIS swap index (${indexName} is an overnight index). Pick an IBOR float index (e.g. EURIBOR_6M), or enter SABR parameters directly with a SABR Params surface.`,
    );
  }
  if (purpose === 'hullWhite') {
    if (c.kind !== 'IborSwapIndex') {
      problems.push(
        `Hull-White calibration needs an IBOR swap index; ${indexName} is an overnight index. Pick an IBOR index (e.g. EURIBOR_6M, USD LIBOR 3M).`,
      );
    }
    if (c.fixed_date_rule !== 'Forward') {
      problems.push(`Hull-White calibration needs the fixed-leg date rule Forward (got ${c.fixed_date_rule}).`);
    }
    if (c.fixed_bdc !== 'ModifiedFollowing' || c.fixed_term_bdc !== 'ModifiedFollowing') {
      problems.push(
        `Hull-White calibration needs ModifiedFollowing for the fixed-leg payment and termination conventions (got ${c.fixed_bdc} / ${c.fixed_term_bdc}).`,
      );
    }
    if (c.fixed_eom) {
      problems.push('Hull-White calibration needs fixed-leg end-of-month off.');
    }
    const fixingCalendar = floatIndex?.calendar;
    if (fixingCalendar) {
      if (c.fixed_calendar !== fixingCalendar) {
        problems.push(
          `Hull-White calibration needs the fixed-leg calendar to be the index fixing calendar ${fixingCalendar} (got ${c.fixed_calendar}).`,
        );
      }
      if (c.float_calendar !== fixingCalendar) {
        problems.push(
          `Hull-White calibration needs the float-leg calendar to be the index fixing calendar ${fixingCalendar} (got ${c.float_calendar}).`,
        );
      }
    }
  }
  return problems;
}

/** One-line summary ("Annual Thirty360 / 6M, TARGET, spot 2"). */
export function summarizeSwapIndexConventions(c: SwapIndexConventions): string {
  const unit = c.float_tenor.unit === 'Months' ? 'M' : c.float_tenor.unit === 'Years' ? 'Y' : c.float_tenor.unit === 'Weeks' ? 'W' : 'D';
  return `fixed ${c.fixed_frequency} ${c.fixed_day_counter}, float ${c.float_tenor.n}${unit}, ${c.calendar}, spot ${c.spot_days}`;
}
