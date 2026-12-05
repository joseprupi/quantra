/**
 * Why a trade (or a bumped quote) has no value, in one plain sentence for a
 * desk user: what is missing and what to do. Built from the typed error code
 * and, where the backend sends them, its `details` (index and fixing date,
 * curve and dates, the snapshot item). The code itself stays in the result
 * drawer, the CSV export and, with "Show technical details" on, next to the
 * sentence.
 *
 * Codes this file cannot make specific (no details from the backend) get a
 * generic sentence for their kind; `PLAIN_REASON_GENERIC_CODES` lists them for
 * the report (backend asks).
 */

import type { components } from '../api/_generated/orchestrator';

export type ErrorDetails = Array<Record<string, unknown>> | null | undefined;

/** The backend's structured cause of a refusal (`error.cause`), read field by field: never parsed from sentences. */
export type ErrorCause = (Partial<components['schemas']['ErrorCause']> & { type?: string }) | null | undefined;

export interface PlainReason {
  /** One sentence: what is missing and what to do. */
  text: string;
  /** True when the sentence names the actual index / curve / date from the details. */
  specific: boolean;
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : typeof v === 'number' ? String(v) : null);

function detail(details: ErrorDetails, ...keys: string[]): string | null {
  for (const d of details ?? []) for (const k of keys) {
    const v = str(d?.[k]);
    if (v) return v;
  }
  return null;
}

/** "EURIBOR_6M" → "EURIBOR 6M" (index ids read as names). */
function indexName(id: string): string {
  return id.replace(/_/g, ' ');
}

const KIND_NOUN: Record<string, string> = {
  curve: 'curve',
  index: 'index',
  vol_surface: 'volatility surface',
  credit_curve: 'credit curve',
  swaption_model: 'swaption model',
  fx_spot: 'FX rate',
  commodity_curve: 'commodity curve',
  commodity_spot_price: 'commodity spot price',
  quote: 'market quote',
  curve_set: 'curve set',
  snapshot: 'market snapshot',
  spot: 'spot price',
};

/** The shared kind of a product-specific code (`swap_ir_curve_not_found` → `curve_not_found`). */
function baseCode(code: string): string {
  const suffixes = [
    'missing_trade_fields',
    'quote_resolution_failed',
    'curve_resolution_failed',
    'index_resolution_failed',
    'surface_resolution_failed',
    'spot_resolution_failed',
    'curve_set_not_found',
    'vol_surface_not_found',
    'curve_not_found',
    'index_not_found',
    'model_not_found',
    'snapshot_not_found',
    'spot_price_not_found',
    'invalid_request',
    'quote_not_a_rate',
    'quote_without_value',
  ];
  for (const s of suffixes) if (code === s || code.endsWith(`_${s}`)) return s;
  if (/^(swap_ir|swaption|bond|cds|equity_option|swap_inflation|fx_forward|commodity_swap)_not_found$/.test(code)) return 'trade_not_found';
  return code;
}

const field_ = (f: string) => f.replace(/_/g, ' ');

/** "the curve “Example · EUR ESTR”" (or "a curve" without a name). */
function objectLabel(cause: NonNullable<ErrorCause>, article: 'the' | 'a' = 'the'): string {
  const kind = str(cause.object_kind);
  const noun = kind ? KIND_NOUN[kind] ?? field_(kind) : 'market data';
  const name = str(cause.object_name);
  if (name) return `the ${noun} “${name}”`;
  return article === 'a' ? `a ${noun}` : `the ${noun}`;
}

const capital = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);
const others = (more: unknown, noun: string) => {
  const n = typeof more === 'number' ? more : 0;
  return n > 0 ? ` (and ${n.toLocaleString('en-US')} other ${noun}${n === 1 ? '' : 's'})` : '';
};

/**
 * One plain sentence from the backend's structured cause (`error.cause`):
 * which market object is missing and for which date, the engine's own text
 * for an engine refusal, the snapshot item dated after the snapshot. Null for
 * `other` or an unknown type (the caller falls back to the code).
 */
export function plainCause(cause: ErrorCause): PlainReason | null {
  if (!cause || !cause.type) return null;
  const date = str(cause.date);
  const asOf = str(cause.as_of);
  switch (cause.type) {
    case 'market_object_dated': {
      const what = capital(objectLabel(cause, 'a'));
      if (!date || !asOf) return null;
      if (cause.relation === 'before')
        return { text: `${what} is dated ${date}, after the valuation date ${asOf}: value on ${date} or later, or rebuild it for ${asOf}.`, specific: true };
      return { text: `${what} is dated ${date} and prices only on that date; the valuation date is ${asOf}: value on ${date}, or rebuild it for ${asOf}.`, specific: true };
    }
    case 'market_object_missing': {
      const what = objectLabel(cause, 'a');
      const role = str(cause.role);
      const roleText = role ? ` (${field_(role)})` : '';
      const more = others(cause.more, 'object');
      if (cause.where === 'snapshot')
        return { text: `The snapshot does not hold ${what}${roleText} this trade uses${more}: build a snapshot that includes it, or value without the snapshot.`, specific: !!str(cause.object_name) };
      const reason = str(cause.reason);
      return {
        text: `${capital(what)}${roleText} this trade uses could not be read${reason ? ` (${reason})` : ''}${more}: check it on the trade page (it may have been deleted).`,
        specific: !!str(cause.object_name),
      };
    }
    case 'quote_missing': {
      const quote = str(cause.quote_id);
      if (!quote) return null;
      return {
        text: `Market quote ${quote} has no value${date ? ` on ${date}` : ''}${others(cause.more, 'quote')}: add it in the Quote Book, or value on another date.`,
        specific: true,
      };
    }
    case 'fixing_missing': {
      const index = str(cause.index);
      if (!index) return null;
      return { text: `No fixing for ${indexName(index)}${date ? ` on ${date}` : ''}: add the fixing to the index, or value on a later date that has it.`, specific: !!date };
    }
    case 'invalid_market_input': {
      const f = str(cause.field);
      const value = str(cause.value);
      const allowed = Array.isArray(cause.allowed) && cause.allowed.length ? cause.allowed.map(String).join(', ') : null;
      return {
        text: `${capital(objectLabel(cause, 'a'))} holds a value the pricer cannot use${f ? ` in ${field_(f)}` : ''}${value ? ` (${value}${allowed ? `; allowed: ${allowed}` : ''})` : ''}: correct it, then value again.`,
        specific: !!str(cause.object_name) || !!f,
      };
    }
    case 'engine_refused': {
      const msg = str(cause.engine_message);
      const where = [
        str(cause.object_name) ? `on ${str(cause.object_name)}` : null,
        str(cause.period) ? `period ${str(cause.period)}` : str(cause.period_index) ? `period ${str(cause.period_index)}` : null,
        str(cause.month) ? `month ${str(cause.month)}` : null,
        str(cause.field) ? `field ${field_(str(cause.field) as string)}` : null,
      ].filter(Boolean);
      return {
        text: `The pricing engine refused this trade${where.length ? ` (${where.join(', ')})` : ''}${msg ? `: “${msg}”` : ''}. Check the trade and the market data it uses.`,
        specific: !!msg,
      };
    }
    case 'engine_unavailable':
      return plainReason('engine_unavailable');
    case 'timed_out':
      return plainReason('timed_out');
    case 'trade_incomplete': {
      const list = Array.isArray(cause.fields) && cause.fields.length ? cause.fields.map(f => field_(String(f))).join(', ') : str(cause.field) ? field_(str(cause.field) as string) : null;
      return { text: list ? `The trade is incomplete (${list}): fill it in on the trade page.` : 'The trade is incomplete: fill in the missing fields on the trade page.', specific: !!list };
    }
    case 'trade_invalid': {
      const f = str(cause.field);
      return { text: f ? `A trade field is not valid (${field_(f)}): correct it on the trade page.` : 'A trade field is not valid: correct it on the trade page.', specific: !!f };
    }
    case 'trade_missing':
      return plainReason('trade_not_found');
    case 'snapshot_item_after_as_of': {
      const f = str(cause.field);
      if (!date || !asOf) return null;
      return {
        text: `${capital(objectLabel(cause, 'a'))} is dated ${date}${f ? ` (${field_(f)})` : ''}, after the snapshot's date ${asOf}: trades that read it can be refused on this snapshot.`,
        specific: true,
      };
    }
    default:
      return null;
  }
}

/**
 * The plain sentence for a refusal: from the structured `cause` when the
 * backend sends one, else from the code and its details.
 */
export function plainReason(code: string | null | undefined, details?: ErrorDetails, field?: string | null, cause?: ErrorCause): PlainReason {
  const fromCause = plainCause(cause);
  if (fromCause) return fromCause;
  const c = baseCode(code ?? '');
  switch (c) {
    case 'missing_required_fixing': {
      const index = detail(details, 'index', 'index_id', 'index_name');
      const date = detail(details, 'fixing_date', 'date');
      if (index && date)
        return { text: `No fixing for ${indexName(index)} on ${date}: add the fixing to the index, or value on a later snapshot that holds it.`, specific: true };
      return { text: 'A past fixing the trade needs is missing: add the fixing to the index, or value on a later snapshot that holds it.', specific: false };
    }
    case 'pricing_as_of_mismatch': {
      const entity = detail(details, 'entity');
      const name = detail(details, 'name', 'curve', 'entity_name') ?? (entity && entity !== 'snapshot' ? entity : null);
      const kind = detail(details, 'kind');
      const ref = detail(details, 'reference_date', 'as_of_date');
      const asOf = detail(details, 'as_of');
      const label = name && kind && !/^[a-z_]+$/.test(kind) ? `${kind} ${name}` : name;
      if (label && ref && asOf)
        return { text: `${label} is dated ${ref} but the valuation date is ${asOf}: value on a snapshot of ${ref}, or update it to the valuation date.`, specific: true };
      return { text: 'Market data the trade uses is dated differently from the valuation date: value on a snapshot of that date, or update the market data.', specific: false };
    }
    case 'pricing_as_of_before_curve_date': {
      const name = detail(details, 'curve', 'name');
      const ref = detail(details, 'reference_date');
      const asOf = detail(details, 'as_of');
      if (name && ref && asOf) return { text: `Curve ${name} starts on ${ref}, after the valuation date ${asOf}: value on a snapshot dated ${ref} or later.`, specific: true };
      return { text: 'A curve the trade uses starts after the valuation date: value on a later snapshot.', specific: false };
    }
    case 'snapshot_missing_item':
    case 'snapshot_item_not_found': {
      const kind = detail(details, 'kind', 'entity');
      const name = detail(details, 'name');
      const noun = kind ? KIND_NOUN[kind] ?? kind.replace(/_/g, ' ') : 'market data';
      if (name) return { text: `The snapshot does not hold the ${noun} ${name} this trade uses: build a new snapshot, or value anyway without this trade.`, specific: true };
      return { text: `The snapshot does not hold ${kind ? `a ${noun}` : 'market data'} this trade uses: build a new snapshot, or value anyway without this trade.`, specific: false };
    }
    case 'snapshot_item_after_as_of':
      return { text: 'Market data in the snapshot is dated after the valuation date: use a snapshot whose data is dated on or before it.', specific: false };
    case 'quote_resolution_failed':
    case 'quote_not_found':
      return { text: 'A market quote the trade needs has no value on the valuation date: add it in the Quote Book, or value on another snapshot.', specific: false };
    case 'curve_resolution_failed':
    case 'curve_not_found':
    case 'curve_set_not_found':
      return { text: 'A curve the trade uses could not be read: check the curve on the trade page (it may have been deleted).', specific: false };
    case 'index_resolution_failed':
    case 'index_not_found':
      return { text: 'An index the trade uses could not be read: check the index on the trade page (it may have been deleted).', specific: false };
    case 'surface_resolution_failed':
    case 'vol_surface_not_found':
      return { text: 'A volatility surface the trade uses could not be read: check it on the trade page (it may have been deleted).', specific: false };
    case 'spot_resolution_failed':
    case 'spot_price_not_found':
      return { text: 'A spot price or FX rate the trade needs has no value on the valuation date: add it, or value on another snapshot.', specific: false };
    case 'model_not_found':
      return { text: 'The model the trade uses could not be read: check it on the trade page.', specific: false };
    case 'trade_not_found':
      return { text: 'The trade no longer exists: it was deleted after it was added to the book.', specific: false };
    case 'trade_amended':
      return { text: 'The trade changed between the two valuations: it is reported as amended.', specific: false };
    case 'missing_trade_fields':
      return { text: field ? `The trade is incomplete (${field.replace(/_/g, ' ')}): fill it in on the trade page.` : 'The trade is incomplete: fill in the missing fields on the trade page.', specific: !!field };
    case 'invalid_trade_field':
      return { text: field ? `A trade field is not valid (${field.replace(/_/g, ' ')}): correct it on the trade page.` : 'A trade field is not valid: correct it on the trade page.', specific: !!field };
    case 'invalid_request':
    case 'engine_invalid_request':
    case 'commodity_swap_refused':
      return { text: 'The trade cannot be valued with these terms and market data: check the trade and the market data it uses.', specific: false };
    case 'invalid_market_input':
    case 'fixings_source_invalid':
      return { text: 'Market data the trade uses is not valid: check its curves, index fixings and surfaces.', specific: false };
    case 'commodity_curve_build_refused':
      return { text: 'The commodity curve the trade uses cannot be built from its prices: check the curve.', specific: false };
    case 'commodity_currency_mismatch':
      return { text: 'The commodity curve and the discount curve have different currencies: correct the trade.', specific: false };
    case 'quote_not_a_rate':
      return { text: 'This quote is not a rate, so a basis-point bump does not apply to it.', specific: false };
    case 'quote_without_value':
      return { text: 'This quote has no value on the snapshot, so it cannot be bumped: add the value in the Quote Book.', specific: false };
    case 'engine_timeout':
    case 'timed_out':
      return { text: 'The valuation took too long: rerun the trades not valued.', specific: false };
    case 'engine_unavailable':
    case 'engine_unreachable':
    case 'engine_upstream_error':
    case 'engine_overloaded':
    case 'engine_client_unavailable':
    case 'engine_pricing_failed':
    case 'md_unreachable':
    case 'md_upstream_error':
    case 'md_client_unavailable':
      return { text: 'The pricing service did not answer for this trade: rerun the trades not valued; if it happens again, tell your administrator.', specific: false };
    case 'not_priced':
    case 'npv_missing':
    case 'roll_not_priced':
      return { text: 'The trade has no value in one of the valuations compared: see that valuation for the reason.', specific: false };
    default:
      return { text: 'The trade could not be valued: open the trade result for the reason, or tell your administrator.', specific: false };
  }
}

/** Plain text for a whole run or report that failed. */
export function plainRunFailure(code: string | null | undefined): string {
  switch (code) {
    case 'snapshot_incomplete':
      return 'The snapshot does not hold everything the book uses: build a new snapshot, or value anyway without the trades concerned.';
    case 'pnl_runs_not_comparable':
      return 'The two valuations cannot be compared (different books or dates in the wrong order): choose two valuations of the same book.';
    case 'pnl_run_not_usable':
      return 'One of the valuations compared did not finish: value the book again, then make the report.';
    case 'pnl_too_many_factors':
      return 'Too many market changes to explain one by one: make the report without the split by market data.';
    default:
      return 'It stopped before the end. Start it again; if it happens again, tell your administrator.';
  }
}

/**
 * Codes that only get a generic sentence because the backend sends no detail
 * naming what is missing (asks for the backend).
 */
export const PLAIN_REASON_GENERIC_CODES = [
  'quote_resolution_failed (no quote id / date in details)',
  'curve_resolution_failed, index_resolution_failed, surface_resolution_failed (no entity name in details)',
  'spot_resolution_failed (no pair / date)',
  'invalid_request, engine_invalid_request (engine text only)',
  'invalid_market_input, fixings_source_invalid (no entity name)',
  'snapshot_item_after_as_of (no item / dates)',
  'ErrorBucket (run summary): no details at all, only code + sample message',
];
