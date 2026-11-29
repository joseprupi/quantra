# API errors

Every error answer has the same JSON envelope:

```json
{
  "error": "Failed to resolve 1 quote ID(s) at as_of=2026-11-16. Stale: GBP.RATES.BOE.OIS.5Y.PAR (latest value 2026-10-01); ...",
  "code": "swap_ir_quote_resolution_failed",
  "error_type": "quote_resolution_failed",
  "request_id": "6f1c...",
  "details": [{"canonical_id": "GBP.RATES.BOE.OIS.5Y.PAR", "as_of": "2026-11-16", "reason": "stale", "latest_as_of": "2026-10-01"}]
}
```

- `error`: a message for people.
- `code`: the stable token to branch on. It never changes once released.
- `error_type`: on the pricing routes (`/v1/price/*`), the product-neutral
  type of the error. The same condition has the same type and the same
  HTTP status on all eight pricing routes, so a client can handle
  "a quote could not be resolved" once. Older pricing codes carry the
  product in their name; they stay, as aliases of the type below.
- `request_id`: also in the `X-Request-Id` response header. Quote it when
  you report a problem; the trace (`GET /v1/traces/{request_id}`) and the
  server log are keyed by it. A 500 always carries one.
- `details`: structured context (the field, the entity, the dates).

## Pricing error types

| `error_type` | HTTP | Codes with this type |
|---|---|---|
| `trade_not_found` | 404 | `swap_ir_not_found`, `swaption_not_found`, `bond_fixed_not_found`, `bond_floating_not_found`, `cds_not_found`, `equity_option_not_found`, `swap_inflation_not_found`, `fx_forward_not_found`, `commodity_swap_not_found` |
| `curve_set_not_found` | 404 | `swap_ir_curve_set_not_found`, `swaption_curve_set_not_found` |
| `curve_not_found` | 404 | `bond_discount_curve_not_found`, `bond_projection_curve_not_found`, `cds_discount_curve_not_found`, `cds_credit_curve_not_found`, `equity_option_discount_curve_not_found`, `swap_inflation_nominal_curve_not_found`, `swap_inflation_inflation_curve_not_found`, `commodity_curve_not_found`, `commodity_spot_price_not_found`, `commodity_discount_curve_not_found` |
| `index_not_found` | 404 | `bond_index_not_found`, `swaption_index_not_found`, `swap_inflation_index_not_found` |
| `vol_surface_not_found` | 404 | `swaption_vol_surface_not_found`, `equity_option_vol_surface_not_found` |
| `model_not_found` | 404 | `swaption_model_not_found` |
| `snapshot_not_found` | 404 | `swap_ir_snapshot_not_found`, `swaption_snapshot_not_found`, `bond_snapshot_not_found`, `cds_snapshot_not_found`, `equity_option_snapshot_not_found`, `swap_inflation_snapshot_not_found`, `fx_forward_snapshot_not_found` |
| `curve_resolution_failed` | 422 | `swap_ir_curve_resolution_failed`, `swaption_curve_resolution_failed`, `bond_curve_resolution_failed`, `cds_curve_resolution_failed`, `cds_credit_curve_resolution_failed`, `equity_option_curve_resolution_failed`, `swap_inflation_curve_resolution_failed`, `fx_forward_curve_resolution_failed`, `commodity_curve_resolution_failed` |
| `index_resolution_failed` | 422 | `swaption_index_resolution_failed`, `swap_inflation_index_resolution_failed`, `fx_forward_index_resolution_failed` |
| `vol_surface_resolution_failed` | 422 | `swaption_surface_resolution_failed`, `equity_option_surface_resolution_failed`, `equity_option_vol_surface_wrong_kind` |
| `spot_resolution_failed` | 422 | `equity_option_spot_resolution_failed`, `fx_forward_fx_spot_resolution_failed` |
| `quote_resolution_failed` | 422 | `swap_ir_quote_resolution_failed`, `swaption_quote_resolution_failed`, `bond_quote_resolution_failed`, `cds_quote_resolution_failed`, `equity_option_quote_resolution_failed`, `swap_inflation_quote_resolution_failed`, `fx_forward_quote_resolution_failed`, `commodity_quote_resolution_failed` |
| `missing_trade_fields` | 422 | `swap_ir_missing_trade_fields`, `swaption_missing_trade_fields`, `bond_missing_trade_fields`, `cds_missing_trade_fields`, `equity_option_missing_trade_fields`, `swap_inflation_missing_trade_fields`, `fx_forward_missing_trade_fields` |
| `invalid_request` | 422 | `swaption_invalid_request`, `equity_option_invalid_request`, `swap_inflation_invalid_request`, `commodity_invalid_request` |
| `commodity_curve_build_refused` | 422 | (the code itself) |
| `commodity_curve_build_not_found` | 404 | (the code itself) |
| `commodity_currency_mismatch` | 422 | (the code itself) |
| `invalid_trade_field` | 422 | (the code itself) |
| `invalid_market_input` | 422 | (the code itself) |
| `pricing_as_of_mismatch` | 422 | (the code itself) |
| `snapshot_missing_item` | 422 | (the code itself) |
| `market_snapshot_not_found` | 404 | (the code itself) |
| `market_snapshot_not_frozen` | 409 | (the code itself) |
| `market_snapshot_conflict` | 422 | (the code itself) |
| `pricing_as_of_before_curve_date` | 422 | (the code itself) |
| `missing_required_fixing` | 422 | (the code itself) |
| `fixings_source_invalid` | 422 | (the code itself) |
| `engine_pricing_failed` | 422 | (the code itself) |
| `engine_invalid_request` | 422 | `commodity_swap_refused` |
| `quote_not_found` | 404 | (the code itself) |
| `md_unreachable` | 502 | (the code itself) |
| `md_upstream_error` | 502 | (the code itself) |
| `md_client_unavailable` | 503 | (the code itself) |
| `engine_unreachable` | 502 | (the code itself) |
| `engine_upstream_error` | 502 | (the code itself) |
| `engine_unavailable` | 502 | (the code itself) |
| `engine_client_unavailable` | 503 | (the code itself) |
| `engine_timeout` | 504 | (the code itself) |
| `engine_overloaded` | 503 | (the code itself): every engine worker busy, nothing computed; send again after a short back-off |

`invalid_trade_field`: an unknown or unusable trade field (the details name
it). `invalid_market_input`: a market object carries a value the pricer
cannot use (unknown enum name, wrong type). `pricing_as_of_mismatch`: a
dated object (a value curve with pillar dates, calibrated equity vol slices,
a snapshot) is used at another `as_of`; the details give both dates.
`commodity_curve_build_refused` / `commodity_curve_build_not_found`: the
engine refused to build a commodity curve (its own 400 / 404, on
`POST /v1/commodity-curves/build` or while pricing a commodity swap). See
"Refused commodity curve builds" below. `commodity_swap_refused` (type
`engine_invalid_request`): the engine refused the commodity swap itself (a
missing fixing, a month without a price, no common pricing day, a field the
pricer refuses); see "Refused commodity swaps" below. `commodity_currency_mismatch`: a
commodity curve or spot price is labelled in one currency and the discount
curve it is used with in another (no conversion is done).
`snapshot_missing_item`: the request (`market_snapshot_id` set) reads a
market object the snapshot does not hold; the details name each one (kind,
id, name). `market_snapshot_not_found` / `market_snapshot_not_frozen` /
`market_snapshot_conflict`: the snapshot is not one of yours, is still being
built, or the request also names a quote snapshot (`snapshot_id`); see
docs/portfolio.md.
`engine_pricing_failed`: the engine accepted the request but could not price
it with these inputs (its message is in the details); retrying cannot help.
The `engine_*` and `md_*` 5xx types are infrastructure: retry later.

## Other routes

The entity routes (`/v1/curves`, `/v1/swaps/ir`, ...) use the generic codes
`validation_error` (422), `not_found` (404), `name_conflict` (409),
`version_mismatch` (412), `in_use` (409), `constraint_violation`,
`invalid_value`, `reference_not_found` (422), `conflict` (409). The request
guards answer `host_not_allowed` / `cross_origin_refused` (403),
`payload_too_large` (413), `unsupported_media_type` (415) and
`too_many_requests` (429, with `Retry-After`). `internal_error` (500) is a
bug: please report it with the request id.

The portfolio routes (docs/portfolio.md) add `book_not_found` (404),
`parent_book_not_found` (422), `book_cycle` (422), `book_not_empty` (409),
`trade_not_found` (404, a position names a trade you do not have),
`position_exists` (409) and `snapshot_item_not_found` (422).

## Refused commodity curve builds

The message (`error`) is the engine's sentence, unchanged; it starts with the
field path (`curves[0].average_quotes[1]: conflicts with the other quotes:
they imply 61.1789473684, it quotes 60.8105263158, a gap of -0.368421052633
(it is determined by 2027-01, 2027-03, average_quotes[0])`). `details[0]`:

| Field | Meaning |
|---|---|
| `source` | `engine` (the engine sent structured details) or `parsed` (read from the sentence, best effort) |
| `reason` | `QuoteConflict`, `RuleRequired`, `FlatCannotResolve`, `SmoothNotUnique`, `MonthOutsideRange`, `QuoteHasNoLiveMonth`, `NonPositivePrice`, `InterpolationRequired`, `NoPricedMonth`, `NotFinite`; spot builds `DateOutsideRange`, `NoPricedPoint`; basis curves `UnknownBase`, `BaseNotContract`, `BasisCycle`, `BaseNotDetermined`, `BasisAndPrice`, `BasisOnExpiredMonth`; basis spot prices `BaseNotSpot`; the swap pricer's refusals on a quote's days `MissingFixing`, `MonthWithoutPrice`, `MonthNotListed`, `NoPricingDay`; `UnknownDiscountingCurve`; or `InvalidInput` / `NotFound` for the other refusals |
| `field` | the field in the request body: `average_quotes[1]`, `rule`, `interpolation`, `contract.months[13]`, `basis.quotes[2]`, `basis.base_commodity_curve_id`, `points[3]` / `points` (a spot price), ... |
| `path` | the engine's path: `curves[0].average_quotes[1]` on a build, `pricing.commodity.curve_builds[0].average_quotes[1]` while pricing a swap (plain field paths; a refusal about a quote's days names its period, `...average_quotes[1].periods[0]`, and `field` is the quote) |
| `message` | the engine's sentence |
| `implied_value`, `quoted_value`, `gap`, `depends_on[]` | `QuoteConflict`: what the other quotes imply, the quote, the difference, and the months (`{"month"}`) and quotes (`{"average_quote"}`) that determine it |
| `months[]` | `RuleRequired`, `FlatCannotResolve`, `SmoothNotUnique`: the months left open; `MonthOutsideRange`, `NonPositivePrice`: the month |
| `average_quote`, `month_index`, `curve` | indexes, when known |
| `commodity_curve`, `commodity_curve_id` | the curve or spot price (name, stored id) the refusal is about |
| `entry_kind`, `commodity_spot_price_id` | `commodity_curve` or `spot_price`; a stored spot price's id |
| `commodity_curve_role` | `base` when the refused entry is a base built for the requested basis curve (absent otherwise) |
| `date`, `dates[]` | spot builds: the point or pricing day the refusal is about |
| `base_curve`, `base_month`, `base_commodity_curve` (= `base_commodity_curve_id`, or `base_commodity_spot_price_id` for a spot base), `base_curve_name` | basis curves and spot prices: the base (index in the engine request, stored id, name) and the base month without a price |
| `cycle[]`, `cycle_positions[]` | `BasisCycle`: the curves (`{name, id}`) whose bases form the cycle, and the engine's request positions |

A conflict between quotes is always refused: there is no tolerance and no
"build anyway".

`depends_on[]` entries may also be `{"date"}` (a spot point's price). A basis
curve whose base is in another currency is `commodity_currency_mismatch`
(`details[0].field` = `basis.base_commodity_curve_id`, `base_commodity_curve`
(id), `base_curve_name`, `base_currency`); a base that does not exist is `commodity_curve_not_found`
(`details[0].field` = `basis.base_commodity_curve_id`). An average quote on a
spot price with `nearby` or `roll_days_before_expiry` is a 422
`validation_error` with `details[0].type` = `commodity_spot_field_forbidden`
and `ctx` = `{field, path}` (`{"field": "average_quotes[1]", "path":
"average_quotes[1].nearby"}`).

A basis spot price's base reference is `basis.base_commodity_spot_price_id`
(stored) or `basis.base_spot_id` (inline): `UnknownBase`, `BaseNotSpot` and
`BasisCycle` name it in `field`; `BasisAndPrice` names the basis quote of the
date (`basis.quotes[i]`). A spread quote (`versus_base`) without its base side
on a contract (`base_nearby` / `base_roll_days_before_expiry`), or with a base
side and no `versus_base`, is a 422 `validation_error` with `details[0].type`
= `commodity_spread_quote_base_side`; `base_nearby` / roll on a spot quote is
`commodity_spot_field_forbidden`.

## Refused commodity swaps

`commodity_swap_refused` (422, `error_type` `engine_invalid_request`): the
engine refused the swap itself. The message is the
engine's sentence; a refusal about the data read names the period first
(`swaps[0].commodity_swap.leg2.periods[4] (2027-05-01 to 2027-05-31):
commodity contract 'SYN_BAS': pricing day 2027-05-25 needs nearby 1 after the
last listed month 2027-06`). `details[0]`:

| Field | Meaning |
|---|---|
| `source` | `engine` (structured details) or `parsed` (from the sentence) |
| `reason` | `MissingFixing`, `MonthWithoutPrice`, `MonthNotListed`, `DateOutsidePoints`, `NoPricingDay`, `NoCommonPricingDay`, `UnknownContract`, `UnknownSpotPrice`, `UnknownDiscountingCurve`, `NotFinite`, `InvalidInput` |
| `field` | the field in the swap body: `leg2.periods[4]`, `common_pricing`, `leg2.price.nearby`, `leg1.price.commodity_curve_id` (inline legs: `contract_id` / `spot_id` / `discounting_curve`), `leg2.discount_curve_id`; for a finished spot price the field of that spot price (`points[2]`) with `spot_price` / `spot_price_id` |
| `path` | the engine's path (`swaps[0].commodity_swap.leg2.periods[4]`) |
| `period_index`, `period` | a period refusal: the index in the leg's periods and `{start_date, end_date}` |
| `swap`, `date`, `month`, `contract_id`, `spot_id` | the engine's data, when they apply (read from the sentence when the engine sent no details) |
| `commodity_curve`, `commodity_curve_id`, `spot_price`, `spot_price_id` | the curve / spot price named by `contract_id` / `spot_id` |
| `leg`, `leg_field`, `leg_cause` | `common_pricing` refusals (`field` stays `common_pricing`): the leg that makes common pricing impossible (`leg1` / `leg2`), its field (`leg1.price_type` for a fixed leg, `leg2.price.observation` for a leg that reads one price per period) and `fixed` / `one_price_per_period`; from the engine's sentence, else from the trade (the first fixed leg, else the first one-price-per-period leg: the engine's order) |
| `nearby`, `last_listed_month` | `MonthNotListed` on a daily-average leg: the pricing day (`date`) needs the `nearby` month after the roll and the contract lists no month after `last_listed_month`; the month the read needs is not listed, so there is no `month` |

`MonthNotListed` names the contract (`contract_id`, with `commodity_curve` /
`commodity_curve_id`) and the period (`field` = `leg2.periods[8]`). On a leg
that reads one price per period it carries `month`, the month of the period's
last day that the contract does not list:

```json
{"source": "engine", "reason": "MonthNotListed", "swap": 0,
 "path": "swaps[0].commodity_swap.leg2.periods[8]", "field": "leg2.periods[8]",
 "month": "2027-06", "contract_id": "SYN_AVG", "period_index": 8,
 "period": {"start_date": "2027-06-01", "end_date": "2027-06-30"},
 "commodity_curve": "...", "commodity_curve_id": "...", "message": "...", "product": "commodity_swaps"}
```

On a daily-average leg it carries `date`, `nearby` and `last_listed_month`
instead (add a month after `last_listed_month` to the curve, or end the swap
earlier). A `common_pricing` refusal:

```json
{"source": "engine", "reason": "InvalidInput", "swap": 0,
 "path": "swaps[0].commodity_swap.common_pricing", "field": "common_pricing",
 "leg": "leg1", "leg_field": "leg1.price_type", "leg_cause": "fixed",
 "message": "...", "product": "commodity_swaps"}
```

A refusal about a curve or spot price built for the swap is the build's
(`commodity_curve_build_refused`, above).
