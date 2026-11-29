import type { IndexDef } from '../types';

/**
 * A saved index as the orchestrator's inline `IndexRef`
 * (`{name, kind, currency, calendar, day_counter, body}`), the shape the
 * floating-bond and swaption price requests take for their float index.
 */
export interface InlineIndexRef {
  name: string;
  kind: 'IborIndex' | 'OvernightIndex';
  currency: string;
  calendar: string;
  day_counter: string;
  body: Record<string, unknown>;
}

export function toInlineIndexRef(def: IndexDef): InlineIndexRef {
  const kind: InlineIndexRef['kind'] = def.index_type === 'Ibor' ? 'IborIndex' : 'OvernightIndex';
  const body: Record<string, unknown> = {
    fixingDays: def.fixing_days,
  };
  if (def.tenor) body.tenor = def.tenor;
  if (def.business_day_convention) body.businessDayConvention = def.business_day_convention;
  if (typeof def.end_of_month === 'boolean') body.endOfMonth = def.end_of_month;
  if (Array.isArray(def.fixings)) body.fixings = def.fixings;
  // The series the saved index reads its fixings from: the backend resolves
  // it on the inline path exactly as on the by-id path, so the form prices
  // what the saved trade prices.
  if (def.fixings_source) body.fixings_source = def.fixings_source;
  return {
    name: def.id,
    kind,
    currency: def.currency,
    calendar: def.calendar,
    day_counter: def.day_counter,
    body,
  };
}
