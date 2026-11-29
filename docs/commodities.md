# Commodities

Commodity curves built from futures and average-price quotes, spot prices,
and commodity swaps. The routes below use the engine's `BuildCommodityCurves`
and `PriceCommoditySwap` endpoints (engine 0.17.5, see
[compatibility.md](compatibility.md)); the swap route sends its curve builds
inside the pricing request (`pricing.commodity.curve_builds`). An engine
without these endpoints answers `engine_upstream_error`. All example data is
synthetic.

The complete request and response schemas are in the OpenAPI document
(`/docs`, tags `commodities`, `data:commodity-curves`,
`data:commodity-spot-prices`, `data:commodity-swaps`).

## Entities

| Path | Entity |
|---|---|
| `/v1/commodity-curves` | A futures contract (id, pricing calendar, own pricing holidays, delivery months with last trading dates and optional prices, past fixings), its average-price quotes, the build settings (`rule`, `interpolation`, `extrapolate_flat`), `as_of_date`, two labels: `currency` (required) and `unit` (free text), and an optional `basis` to another stored curve. |
| `/v1/commodity-spot-prices` | A spot price assessment: forward prices by date (`points`; a point without `price` is to be built), past published prices (`fixings`), pricing calendar and holidays, `interpolation` (`Linear`, `BackwardFlat`, `ForwardFlat`), `extrapolate_flat`, `as_of_date`, `currency`, `unit`, `average_quotes` + `rule` to build its points from, and an optional `basis` to another stored spot price. Its engine id (the `spot_id` in the deltas) is its `name`. |
| `/v1/commodity-swaps` | One commodity swap per row: `leg1`, `leg2`, and `common_pricing` (default `false`). |

Every entity has the usual routes: create, list (`?deleted=include|only`,
`fields=summary`), read, PATCH with `If-Match` (412 `version_mismatch`),
soft delete and `:restore`, `/versions`, `/dependents`. A `fields=summary`
list row has the scalar columns only (id, name, timestamps, `version`;
curves and spot prices also `currency`, `unit`, `as_of_date` and the build
settings; swaps `common_pricing`): no `contract`, `average_quotes`,
`points`, `fixings`, `basis`, `leg1` or `leg2` keys.

Every month price (`contract.months[].price`) and every average quote
(`average_quotes[].price`) is either a typed value or a link to a market-data
series (`quote_id`): see [Linked prices](#linked-prices-quote_id). A month
with neither is to be built.

References inside the JSON are entity ids: a futures leg names a commodity
curve (`price.commodity_curve_id`), a spot leg a spot price
(`price.spot_price_id`), a leg and a multi-period average quote a rate curve
(`discount_curve_id`, a `/v1/curves` row). Fields the engine does not need
are `null` / absent.

Currency and unit are labels: nothing is converted. A commodity curve or spot
price is checked against the currency of the discount curve it is used with
(when that curve has one): a difference is `commodity_currency_mismatch`.

A commodity curve and a spot price carry explicit dates, so they price only
at their own `as_of_date`, like a value curve with dated pillars (the
platform's rule for dated market objects); another As-Of is
`pricing_as_of_mismatch`.

## Building a curve: `POST /v1/commodity-curves/build`

Body: `commodity_curve_id` (a stored curve) or `commodity_curve` (inline,
same shape as the entity), `include_details`, `calendar_overrides`, and for
an inline curve whose average quotes name an inline rate curve
(`discounting_curve`), `curves`. Nothing is stored. The build runs at the
curve's `as_of_date`.

Response: the contract with every live month priced (`contract`, ready for a
swap) and the engine's report: `status` (`Unique` / `Underdetermined`),
`rule`, `unknowns`, `equations`, `rank`, `max_repricing_difference`,
`months[]` (`month`, `price`, `source`: `Quoted`, `Solved`, `Assumed`,
`Interpolated`, `Extrapolated`), `average_quotes[]` (`repriced`,
`difference`, `status`), and with `include_details` the weights and constant
of each average quote, the sensitivities of each determined month to each
quote and `max_sensitivity` (large = a fragile build).

```json
{"commodity_curve_id": "6d3153b2-37fd-4c36-b228-f971af4589ac", "include_details": true}
```

```json
{
  "commodity_curve_id": "6d3153b2-37fd-4c36-b228-f971af4589ac",
  "name": "Example · SYN_Q months and quarter (average quotes)",
  "currency": "USD", "unit": "bbl", "as_of_date": "2026-11-13",
  "contract": {"id": "SYN_Q", "pricing_calendar": "WeekendsOnly", "months": [
    {"month": "2027-01", "last_trade_date": "2027-01-29", "price": 49.99999999999998},
    {"month": "2027-02", "last_trade_date": "2027-02-26", "price": 51.999999999999986},
    {"month": "2027-03", "last_trade_date": "2027-03-31", "price": 57.02460265612106}]},
  "report": {"status": "Unique", "unknowns": 3, "equations": 3, "rank": 3,
    "max_repricing_difference": 1.4210854715202004e-14,
    "months": [{"month": "2027-03", "price": 57.02460265612106, "source": "Solved",
      "sensitivities": [{"average_quote": 0, "value": -1.0069437331856348},
                        {"average_quote": 1, "value": -1.0037714565640978},
                        {"average_quote": 2, "value": 3.010715189749734}]}],
    "average_quotes": [{"repriced": 53.0, "difference": 0.0, "status": "Used",
      "weights": [{"month": "2027-01", "weight": 0.3344533340828355},
                  {"month": "2027-02", "weight": 0.33339967193892445},
                  {"month": "2027-03", "weight": 0.3321469939782398}], "constant": 0.0}],
    "max_sensitivity": 3.010715189749734}
}
```

(Trimmed: the report lists every month and every quote.) A refused build is
`commodity_curve_build_refused` (422) or `commodity_curve_build_not_found`
(404) with the engine's sentence as the message and structured `details`; see
[API errors](api-errors.md#refused-commodity-curve-builds). Conflicting quotes
are always refused: there is no tolerance.

## Pricing a swap: `POST /v1/price/swap/commodity`

Body: `commodity_swap_id` or `commodity_swap` (`leg1`, `leg2`), `as_of`,
`include_flows`, `include_observations`, `include_build_details`,
`calendar_overrides`. An inline swap may reference stored entities by id, or
inline objects given in the same body: `commodity_curves` (named by
`contract_id`, the curve's `contract.id`), `spot_prices` (named by `spot_id`,
the spot price's `name`), `curves` (rate curves named by `discounting_curve`).

The swap is priced in ONE engine call: every
commodity curve a futures leg uses (and its bases), every spot price with
points to build, average quotes or a basis (and its bases) go in
`pricing.commodity.curve_builds`, built and registered by the engine before it
prices (`PriceCommoditySwap`); a spot price with nothing to build goes in
`pricing.commodity.spot_prices` as is. The trace (`GET /v1/traces/{request_id}`)
shows the one engine call; a pricing-history row is written like for every
product. `include_build_details` is accepted and has no effect any more (every
build summary carries `max_sensitivity`).

Response: `result` (`npv`, `fair_fixed_price` for fixed against floating or
`fair_spread` for floating against floating, `legs[]` with `npv` and, with
`include_flows`, `flows[]` and, with `include_observations`, one observation
per pricing day; `deltas[]`: the NPV change per unit change of each built
price, futures by contract and month, spot points by spot id and date;
`quote_deltas[]`: the NPV change per unit change of each INPUT quote of the
curves and spot prices built for the swap, see below), the market used:
`commodity_curves[]` and `spot_prices[]` (each with `role` `leg` / `base` and
its build summary `report` = `{status, rule, max_repricing_difference,
max_sensitivity}`; the months / points of the build are on
`/v1/commodity-curves/build`), `discount_curves[]`, and `curve_builds[]` (every
entry built in the call, in the engine's order: `id`, `kind`
`commodity_curve` / `spot_price`, `name`, `commodity_curve_id` /
`commodity_spot_price_id`, `role`, `status`, `max_repricing_difference`,
`max_sensitivity`). Changed with engine .4: the summaries no longer carry
`unknowns` / `equations` / `rank` / `months`, and `spot_prices[].points` (the
built points) is gone.

```json
{"commodity_swap_id": "2e4b38aa-6f3f-4a69-a063-4f9bac500a52", "as_of": "2026-11-13",
 "include_flows": true, "include_observations": true}
```

```json
{
  "pricing_history_id": "a28492ca-7e87-4025-9844-a8aca48c7e5a",
  "request_id": "3dc2e68335494bb1be0e189f193d143c",
  "as_of": "2026-11-13",
  "result": {
    "npv": 23978.450309136882, "fair_spread": 0.6566958602196802,
    "legs": [
      {"npv": 3613127.5738668703, "flows": [{"start_date": "2027-01-01", "end_date": "2027-01-31",
        "payment_date": "2027-02-05", "pricing_days": 19, "realised_days": 0,
        "average": 60.81052631578948, "expected_average": 60.81052631578948, "spread": 0.0,
        "quantity": 10000.0, "amount": 608105.2631578948, "discount": 0.9908367612592129,
        "present_value": 602533.0494520499,
        "observations": [{"date": "2027-01-04", "contract_month": "2027-02", "price": 60.7, "source": "Curve"}]}]},
      {"npv": -3589149.1235577334, "flows": ["..."]}],
    "deltas": [{"contract_id": "SYN_CL", "month": "2027-02", "delta": 6257.916386900294},
               {"spot_id": "Example · SYN_SPOT spot price (Linear)", "date": "2027-07-15", "delta": -1299.149045448626}]
  },
  "commodity_curves": [{"commodity_curve_id": "63bb4e7c-e702-4ad3-9355-50fef5860212",
    "name": "Example · SYN_CL futures, fully quoted with fixings", "contract_id": "SYN_CL",
    "currency": "USD", "unit": "bbl",
    "report": {"status": "Unique", "unknowns": 14, "equations": 14, "rank": 14,
               "max_repricing_difference": 0.0, "months": ["..."]}}],
  "spot_prices": [{"spot_price_id": "61524d38-bda0-4d20-a4da-ad025a44357c",
    "name": "Example · SYN_SPOT spot price (Linear)", "currency": "USD", "unit": "bbl"}],
  "discount_curves": [{"curve_id": "6a6ed8fe-3b40-4a0b-afdb-7f72b09a4e4a",
    "name": "Example · USD OIS synthetic DFs 2026-11-13 (commodity swaps)",
    "engine_id": "6a6ed8fe-3b40-4a0b-afdb-7f72b09a4e4a", "currency": "USD"}]
}
```

## Spot price builds

A spot price's forward points can be built from average-price quotes, like a
contract's months. On the spot price entity:

* `points[]`: `{date, price}`; a point WITHOUT `price` is an unknown to be
  built (stored and returned without a `price` key). A point with a price is a direct price (it enters the equations).
* `average_quotes[]`: as on a commodity curve (`price`, `periods`, and with
  several periods `quantity_basis`, payment terms and `discount_curve_id`),
  but WITHOUT `nearby` / `roll_days_before_expiry` (a spot has no months).
  Given, they are a 422 `validation_error` with `details[0].type` =
  `commodity_spot_field_forbidden`, `ctx` = `{"field": "average_quotes[1]",
  "path": "average_quotes[1].nearby"}` (on create, PATCH and an inline build).
  Spot quotes are typed only (no `quote_id` link in this version).
* `rule`: `Flat` / `Smooth` when the quotes leave points open (`Smooth` works
  on the date axis: second divided differences).
* The spot's own `interpolation` / `extrapolate_flat` read it (no build-level
  interpolation exists on a spot, so the engine's "interpolation on a spot
  build" refusal cannot arise from the platform).

`POST /v1/commodity-curves/build` with `commodity_spot_price_id` (stored) or
`commodity_spot_price` (inline, entity shape) builds it. Response: `spot` (the
spot with every point priced: copy `spot.points` into the entity's `points`
to keep the built values, "use built points") and `report` with `points[]`
(`date`, `price`, `source`, with details `sensitivities[]` where a direct
point is named `{"date"}`) instead of `months[]`; average-quote `weights[]`
name points by `date`.

```json
{"commodity_spot_price_id": "53fe3a48-2349-4635-bb66-a5a85f0b3a64", "include_details": true}
```

```json
{
  "request_id": "adbe6eea266c4adbbe1fb04406ff70c7",
  "commodity_spot_price_id": "53fe3a48-2349-4635-bb66-a5a85f0b3a64",
  "name": "Example · SYN_SPOT built from monthly averages (Linear)",
  "currency": "USD", "unit": "bbl", "as_of_date": "2026-11-13",
  "spot": {"id": "Example · SYN_SPOT built from monthly averages (Linear)",
    "pricing_calendar": "WeekendsOnly", "pricing_holidays": [], "interpolation": "Linear",
    "extrapolate_flat": false, "fixings": [],
    "points": [{"date": "2026-11-30", "price": 60.0}, {"date": "2026-12-31", "price": 60.400000000000006},
               {"date": "2027-01-31", "price": 60.79999999999997}, {"date": "2027-02-28", "price": 61.10000000000002},
               {"date": "2027-03-31", "price": 61.29999999999997}]},
  "report": {"status": "Unique", "unknowns": 5, "equations": 5, "rank": 5,
    "max_repricing_difference": 7.105427357601002e-15, "months": [],
    "points": [{"date": "2026-11-30", "price": 60.0, "source": "Quoted",
                "sensitivities": [{"date": "2026-11-30", "value": 1.0}, {"average_quote": 0, "value": 0.0}, "..."]},
               {"date": "2026-12-31", "price": 60.400000000000006, "source": "Solved",
                "sensitivities": [{"date": "2026-11-30", "value": -0.9374999999999998},
                                  {"average_quote": 0, "value": 1.9374999999999996}, "..."]}, "..."],
    "average_quotes": [{"repriced": 60.20645161290324, "difference": 0.0, "status": "Used",
      "weights": [{"date": "2026-11-30", "weight": 0.48387096774193544},
                  {"date": "2026-12-31", "weight": 0.5161290322580646}], "constant": 0.0}, "..."],
    "max_sensitivity": 2.112453843571668},
  "bases": [], "resolved_quotes": []
}
```

A swap whose spot leg names a spot price with a point to build or with
average quotes builds it in the same `BuildCommodityCurves` call as the
curves and prices on the built points; `spot_prices[]` of the price response
then carries `report` (summary) and `points` (the points priced on). A spot
price whose points are all priced and that has no quotes is sent as is (no
build, the request is the same as before .3).

## Basis contracts

A commodity curve can be priced as a basis to another commodity curve (its
base): each month's price = the base price of that month + the basis.
`basis` on the curve entity:

| Field | Meaning |
|---|---|
| `base_commodity_curve_id` | The base: a stored commodity curve, same currency (else 422 `commodity_currency_mismatch`, `field` `basis.base_commodity_curve_id`), dated the same day (else `pricing_as_of_mismatch`). Not found: 404 `commodity_curve_not_found` with that `field`. |
| `base_contract_id` | Inline build requests only, instead of the id: the contract id of a curve given in the request's `commodity_curves` (a stored curve must use the id). |
| `base_price` | `SameMonth` (the base month = this month minus `base_month_offset`) or `MonthAverage` (the average of the base's `base_nearby` month over the calendar month, roll `base_roll_days_before_expiry`). The engine checks which fields go with which mode. |
| `quotes[]` | `{month, value}`: `value` = this contract minus the base (a basis quoted the other way round is sent negated). Months without a basis quote are filled ON THE BASIS with the curve's `interpolation` / `extrapolate_flat`, or solved by the curve's average quotes. |

`basis: null` in a PATCH makes the curve an outright curve again. The base
appears in `GET /v1/commodity-curves/{base}/dependents` (and blocks
`DELETE ...?if_unused=true`).

Building a basis curve builds its base (and the base's base, ...) in the SAME
engine call, bases first. The response is the basis curve as usual
(`contract`, `report` whose months add `base_price` and `basis`; source
`Basis` for a quoted basis month) plus `bases[]`: each base built
(`commodity_curve_id`, `name`, `contract_id`, `currency`, `unit`, `contract`,
`report`, `resolved_quotes`), nearest base first. Linked prices of the base
are read as for any curve.

```json
{"commodity_curve_id": "a2f893c6-b632-48bd-a9fb-5369a698920d"}
```

```json
{
  "commodity_curve_id": "a2f893c6-b632-48bd-a9fb-5369a698920d",
  "name": "Example · SYN_BAS basis to SYN_CL (same month)",
  "currency": "USD", "unit": "bbl", "as_of_date": "2026-11-13",
  "contract": {"id": "SYN_BAS", "pricing_calendar": "WeekendsOnly", "months": [
    {"month": "2026-12", "last_trade_date": "2026-11-24", "price": 60.8},
    {"month": "2027-01", "last_trade_date": "2026-12-23", "price": 61.15}, "..."]},
  "report": {"status": "Unique", "unknowns": 7, "equations": 7, "rank": 7,
    "max_repricing_difference": 0.0, "months": [
      {"month": "2026-12", "price": 60.8, "source": "Basis", "base_price": 60.0, "basis": 0.7999999999999972},
      {"month": "2027-01", "price": 61.15, "source": "Basis", "base_price": 60.4, "basis": 0.75}, "..."]},
  "bases": [{"commodity_curve_id": "7b93b651-f7cc-41e5-9435-14063c2d59c1",
    "name": "Example · SYN_CL futures, fully quoted with fixings", "contract_id": "SYN_CL",
    "currency": "USD", "unit": "bbl", "contract": {"id": "SYN_CL", "...": "..."},
    "report": {"status": "Unique", "...": "..."}, "resolved_quotes": ["... 14 entries"]}],
  "resolved_quotes": []
}
```

**Building an edited, unsaved stored curve**: send `commodity_curve_id` AND
`commodity_curve` (the edited body). The body is built; the id identifies it,
so a base chain that comes back to that id (A basis to B, B basis to A) reaches
the edited body and the engine answers `BasisCycle` (one entry per contract),
never `BaseNotContract`. Without the id, a stored base that leads back to a
stored curve with the requested body's contract id is matched by contract id
the same way. The response echoes the id. Same for a spot price
(`commodity_spot_price_id` + `commodity_spot_price`).

An inline build names an inline base:

```json
{"commodity_curve": {"name": "SYN_BAS", "currency": "USD", "as_of_date": "2026-11-13",
   "contract": {"id": "SYN_BAS", "...": "..."},
   "basis": {"base_contract_id": "SYN_CL", "base_price": "SameMonth",
             "quotes": [{"month": "2026-12", "value": 0.8}]}},
 "commodity_curves": [{"name": "SYN_CL", "currency": "USD", "as_of_date": "2026-11-13",
   "contract": {"id": "SYN_CL", "...": "..."}}]}
```

A swap on a basis curve (a futures leg naming it) builds the base and the
basis curve in one call; `commodity_curves[]` of the price response lists the
base with `role: "base"` and the basis curve with `role: "leg"` and
`base_contract_id`:

```json
"commodity_curves": [
  {"commodity_curve_id": "7b93b651-f7cc-41e5-9435-14063c2d59c1", "name": "Example · SYN_CL futures, fully quoted with fixings",
   "contract_id": "SYN_CL", "currency": "USD", "unit": "bbl", "role": "base", "report": {"...": "..."}},
  {"commodity_curve_id": "a2f893c6-b632-48bd-a9fb-5369a698920d", "name": "Example · SYN_BAS basis to SYN_CL (same month)",
   "contract_id": "SYN_BAS", "currency": "USD", "unit": "bbl", "role": "leg", "base_contract_id": "SYN_CL",
   "report": {"...": "..."}}]
```

A swap may use one curve per contract id, bases included
(`commodity_invalid_request` otherwise).

### Refused spot and basis builds

Same envelope as every refused build (`commodity_curve_build_refused` 422 /
`commodity_curve_build_not_found` 404, `details[0]` with `source`, `reason`,
`field`, `path`, `message`; see [API errors](api-errors.md#refused-commodity-curve-builds)).
`field` is the row in the PLATFORM body (a spot's points are top-level:
`points[3]`, not `spot.points[3]`):

| `reason` | `field` | Other fields |
|---|---|---|
| `DateOutsideRange` | the point on `date` (`points[i]`), else the quote (`average_quotes[k]`) | `date`, `dates`, `average_quote` |
| `NoPricedPoint` | `points` | `dates` |
| `UnknownBase` (404), `BaseNotContract` | `basis.base_commodity_curve_id` (stored) / `basis.base_contract_id` (inline) | |
| `BasisCycle` | same | `cycle[{name, id}]` (the curves, in the engine's order; its request positions in `cycle_positions`), `base_commodity_curve` (id), `base_curve_name` |
| `BaseNotDetermined` | `basis.base_*` (the engine's path) or `contract.months[i]` | `month`, `base_month`, `base_commodity_curve` (id), `base_curve_name` |
| `BasisAndPrice`, `BasisOnExpiredMonth` | `basis.quotes[i]` (the month's basis quote) | `month` |
| `QuoteConflict` on a spot | `average_quotes[k]` | `depends_on[]` may hold `{"date"}` |

`commodity_curve` / `commodity_curve_id` name the entity the engine refused;
when it is a base built for the requested curve, `commodity_curve_role` is
`base`. Example (two stored curves, each the base of the other):

```json
{"error": "curves[0].basis.base: the bases form a cycle: curves[0] -> curves[1] -> curves[0]",
 "code": "commodity_curve_build_refused",
 "details": [{"source": "engine", "reason": "BasisCycle", "curve": 0, "path": "curves[0].basis.base",
   "base_curve": 1, "field": "basis.base_commodity_curve_id",
   "commodity_curve": "cycle B", "commodity_curve_id": "0713f940-740d-4d59-99cf-7e3a7118f4b6",
   "commodity_curve_role": "base", "base_curve_name": "cycle A",
   "base_commodity_curve": "d396bf84-c80f-4cef-935a-1a003f755a8c",
   "base_commodity_curve_id": "d396bf84-c80f-4cef-935a-1a003f755a8c",
   "cycle": [{"name": "cycle B", "id": "0713f940-740d-4d59-99cf-7e3a7118f4b6"},
             {"name": "cycle A", "id": "d396bf84-c80f-4cef-935a-1a003f755a8c"}],
   "cycle_positions": [0, 1], "product": "commodity_swaps"}]}
```

```json
{"error": "curves[1].basis.quotes[1]: month 2027-01 also has a price; give either the price or the basis",
 "code": "commodity_curve_build_refused",
 "details": [{"source": "engine", "reason": "BasisAndPrice", "curve": 1, "path": "curves[1].basis.quotes[1]",
   "month": "2027-01", "field": "basis.quotes[1]", "commodity_curve": "basis and price",
   "commodity_curve_id": "37d52cae-42bd-4cfd-b507-68f48317ae0b", "product": "commodity_swaps"}]}
```

```json
{"error": "curves[0].average_quotes[3]: commodity spot price 'outside': 2027-04-01 is outside its points (2026-11-30 to 2027-03-31) and extrapolate_flat is false",
 "code": "commodity_curve_build_refused",
 "details": [{"source": "engine", "reason": "DateOutsideRange", "curve": 0, "path": "curves[0].average_quotes[3]",
   "average_quote": 3, "date": "2027-04-01", "field": "average_quotes[3]", "commodity_curve": "outside",
   "product": "commodity_swaps"}]}
```

## Common pricing, observation and spot basis

### Common pricing

`common_pricing: true` on a swap (entity column, also on an inline
`commodity_swap`): with two floating legs a period's pricing days are the days
both legs price (each one's calendar and own holidays). A fixed leg, or a leg
reading one price per period, is refused by the engine
(`commodity_swap_refused`, `field` `common_pricing`). Seeded: "Example ·
Futures vs SYN_SPOT + 0.25, each leg on its own pricing days" (NPV
27974.669284017757, fair spread 0.7213402452842969) and "..., common pricing"
(27769.247772749513, 0.7178791346443523), the same legs; both == the engine's
`synthetic_futures_vs_spot_common_pricing.json`.

```json
{"name": "cp", "common_pricing": true,
 "leg1": {"pay_receive": "Receive", "price_type": "FuturesFloatingPrice",
          "price": {"commodity_curve_id": "<SYN_CL curve>", "nearby": 1, "roll_days_before_expiry": 0, "spread": 0.0}, "...": "..."},
 "leg2": {"pay_receive": "Pay", "price_type": "SpotFloatingPrice",
          "price": {"spot_price_id": "<spot>", "spread": 0.25}, "...": "..."}}
```

### One price per period

`observation` on a futures leg's price: `DailyAverage` (absent = the
default; `nearby` and `roll_days_before_expiry` required) or
`OnePricePerPeriod` (a contract whose settlement is itself a period average):
each period reads the month of its last day on the earlier of the payment
date and that month's last trading date; `nearby` / roll are left out (given,
the engine refuses: `commodity_swap_refused`, `field` `leg2.price.nearby`),
so is a quantity `PerPricingDay`. The flow has one observation
(`pricing_days` 1). Seeded: "Example · SYN_AVG calendar-month average
contract" and "Example · Fixed vs SYN_AVG one price per period (Oct-26 to
Mar-27)", NPV -11867.302511831746 (== engine).

```json
"leg2": {"price_type": "FuturesFloatingPrice",
         "price": {"commodity_curve_id": "<SYN_AVG curve>", "observation": "OnePricePerPeriod", "spread": 0.0}, "...": "..."}
```

Flow (with `include_flows` + `include_observations`):

```json
{"start_date": "2026-11-01", "end_date": "2026-11-30", "payment_date": "2026-12-29", "pricing_days": 1,
 "realised_days": 0, "average": 60.1, "expected_average": 60.1, "spread": 0.0, "quantity": 10000.0,
 "amount": 601000.0, "discount": 0.9949715891090927, "present_value": 597977.9250545647,
 "observations": [{"date": "2026-11-30", "contract_month": "2026-11", "price": 60.1, "source": "Curve"}]}
```

### Basis spot prices

`basis` on a spot price: `{base_commodity_spot_price_id, quotes: [{date,
value}]}` (inline requests: `base_spot_id`, the name of a spot price given in
`commodity_spot_prices` of a build or `spot_prices` of a swap). A point's base
price is the base spot read on its date; a quote's date must be one of the
spot's points (that point = base + value, source `Basis`); points no quote
determines are filled on the basis with the spot's own interpolation or
solved by its average quotes. `basis: null` in a PATCH makes the spot price
outright again; the base is listed in its `/dependents`. The base must be in
the same currency (`commodity_currency_mismatch`, field
`basis.base_commodity_spot_price_id`) and dated the same day
(`pricing_as_of_mismatch`); a missing one is `commodity_spot_price_not_found`
with that field. The build sends the base (and its base, ...) in the same
call, bases first; the response adds `bases[]` (`commodity_spot_price_id`,
`name`, `currency`, `unit`, `spot`, `report`, nearest base first) and the
report points add `base_price` / `basis`. A swap on a basis spot price builds
both inside the pricing call (a fully priced base is sent as a build entry);
`spot_prices[]` lists the base with `role: "base"` and the basis spot price
with `base_spot_price_name`.

```json
{"name": "Example · SYN_SPOT_LOC basis to SYN_SPOT (by date, December spread)", "...": "...",
 "points": [{"date": "2026-11-30"}, {"date": "2026-12-31"}, "...", {"date": "2027-06-30"}],
 "average_quotes": [{"price": 0.45, "versus_base": true,
                     "periods": {"start_date": "2026-12-01", "end_date": "2026-12-31", "frequency": "Once"}}],
 "basis": {"base_commodity_spot_price_id": "579be4b9-c90f-41c6-a301-90ac9aedfac0",
           "quotes": [{"date": "2026-11-30", "value": 0.4}, {"date": "2027-03-31", "value": 0.55},
                      {"date": "2027-06-30", "value": 0.6}]}}
```

`POST /v1/commodity-curves/build` `{"commodity_spot_price_id": "<SYN_SPOT_LOC>", "include_details": true}`
(trimmed):

```json
{"spot": {"id": "Example · SYN_SPOT_LOC basis to SYN_SPOT (by date, December spread)", "points": [
   {"date": "2026-11-30", "price": 60.025}, {"date": "2026-12-31", "price": 60.3804664723032}, "..."]},
 "report": {"status": "Unique", "points": [
   {"date": "2026-11-30", "price": 60.025, "source": "Basis", "base_price": 59.625, "basis": 0.3999999999999986,
    "sensitivities": [{"date": "2026-11-30", "value": 1.0}, {"average_quote": 0, "value": 0.0},
      {"date": "2026-11-15", "value": 0.4999999999318109, "curve": 0,
       "curve_name": "Example · SYN_SPOT spot price (base of SYN_SPOT_LOC)",
       "commodity_spot_price_id": "579be4b9-c90f-41c6-a301-90ac9aedfac0", "commodity_curve_role": "base"}, "..."]},
   {"date": "2026-12-31", "price": 60.3804664723032, "source": "Solved", "base_price": 59.87903225806452,
    "basis": 0.5014342142386781}, "..."],
   "average_quotes": [{"repriced": 0.45000000000000284, "difference": 2.831068712794149e-15, "status": "Used",
     "weights": [{"date": "2026-11-30", "weight": 0.4970674486803518}, {"date": "2026-12-31", "weight": 0.5029325513196481}],
     "constant": -59.75377565982403}]},
 "bases": [{"commodity_spot_price_id": "579be4b9-c90f-41c6-a301-90ac9aedfac0",
            "name": "Example · SYN_SPOT spot price (base of SYN_SPOT_LOC)", "currency": "USD", "unit": "bbl",
            "spot": {"id": "Example · SYN_SPOT spot price (base of SYN_SPOT_LOC)", "...": "..."},
            "report": {"status": "Unique", "...": "..."}}]}
```

Sensitivities (curves and spot prices alike, with `include_details`): the
entry's own inputs carry nothing extra; an input of a base carries the
engine's `curve` (its request position) and the platform's `curve_name`,
`commodity_curve_id` or `commodity_spot_price_id` (stored bases) and
`commodity_curve_role: "base"`.

### Spread quotes (`versus_base`)

An average quote of a basis curve or basis spot price with `versus_base:
true` quotes `price` = this curve's average over the periods minus the base's
average over the same periods (the difference of two fair fixed prices). On a
contract the base side needs `base_nearby` and `base_roll_days_before_expiry`
(422 `validation_error` type `commodity_spread_quote_base_side` when missing,
or when given without `versus_base`); on a spot price there is no base month
(`base_nearby` / roll are `commodity_spot_field_forbidden`). `versus_base` on
a curve without a basis is refused by the engine
(`commodity_curve_build_refused`, `field` `average_quotes[0]`). A spread quote
can be linked (`quote_id`) like any average quote. Seeded: "Example · SYN_BAS
with a Q1-27 spread to SYN_CL (versus base)" (basis quotes on January and May,
Q1-27 spread 0.80, rule Smooth) and a fixed swap on it (Jan-27 to Apr-27, NPV
5677.313835235778 == engine on the example's entries).

```json
"average_quotes": [{"price": 0.8, "versus_base": true, "nearby": 1, "roll_days_before_expiry": 0,
                    "base_nearby": 1, "base_roll_days_before_expiry": 0,
                    "periods": {"start_date": "2027-01-01", "end_date": "2027-03-31", "frequency": "Once"}}]
```

### Quote deltas

`result.quote_deltas[]`: per input quote of each entry built for the swap.
Engine fields `curve_id` (the entry: a contract id or a spot price's name),
`month` / `date` (a direct price or a basis quote) or `average_quote`,
`delta`; platform fields `kind`, `name`, `commodity_curve_id` /
`commodity_spot_price_id`, `field` (the row of the entity body:
`contract.months[i]`, `points[i]`, `basis.quotes[i]`, `average_quotes[k]`)
and `quote_id` for a linked row. Inputs of a base are listed under the base.
Pricing "Example · Fixed vs SYN_SPOT_LOC basis spot price (Dec-26 to Mar-27)"
(NPV 1235.4767568488605) by id (trimmed):

```json
"quote_deltas": [
  {"curve_id": "Example · SYN_SPOT spot price (base of SYN_SPOT_LOC)", "date": "2026-11-15", "delta": -2490.633442472015,
   "kind": "spot_price", "name": "Example · SYN_SPOT spot price (base of SYN_SPOT_LOC)",
   "commodity_spot_price_id": "579be4b9-c90f-41c6-a301-90ac9aedfac0", "field": "points[0]"}, "..."],
"curve_builds": [
  {"id": "Example · SYN_SPOT spot price (base of SYN_SPOT_LOC)", "kind": "spot_price", "name": "...",
   "commodity_spot_price_id": "579be4b9-c90f-41c6-a301-90ac9aedfac0", "role": "base", "status": "Unique",
   "max_repricing_difference": 0.0, "max_sensitivity": 1.0},
  {"id": "Example · SYN_SPOT_LOC basis to SYN_SPOT (by date, December spread)", "kind": "spot_price", "name": "...",
   "commodity_spot_price_id": "0043288e-6d3b-4aea-ae06-4402e0849f1c", "role": "leg", "status": "Unique",
   "max_repricing_difference": 2.831068712794149e-15, "max_sensitivity": 1.9883381924198251}]
```

(`quote_deltas` is under `result`; `curve_builds` at the response root.) A
swap with nothing to build (a fixed leg against a finished spot price) has
`quote_deltas: []` and `curve_builds: []`.

### Refused swaps

The engine's refusals of the swap itself are `commodity_swap_refused` (422,
`error_type` `engine_invalid_request`) with a plain field path and, for a
period, its index and dates (see [API errors](api-errors.md#refused-commodity-swaps)):

```json
{"code": "commodity_swap_refused", "error_type": "engine_invalid_request",
 "error": "swaps[0].commodity_swap.leg2.periods[4] (2027-05-01 to 2027-05-31): commodity contract 'SYN_BAS': pricing day 2027-05-25 needs nearby 1 after the last listed month 2027-06",
 "details": [{"source": "engine", "reason": "MonthNotListed", "swap": 0,
   "path": "swaps[0].commodity_swap.leg2.periods[4]", "field": "leg2.periods[4]", "period_index": 4,
   "period": {"start_date": "2027-05-01", "end_date": "2027-05-31"}, "date": "2027-05-25",
   "contract_id": "SYN_BAS", "commodity_curve": "Example · SYN_BAS with a Q1-27 spread to SYN_CL (versus base)",
   "commodity_curve_id": "0f457a15-e663-4365-b2bd-ffd45a7f6566", "product": "commodity_swaps"}]}
```

Other forms seen live: `common_pricing` with a fixed leg → `field`
`common_pricing` ("swaps[0].commodity_swap.common_pricing needs two floating
legs (leg1 is fixed)"); `nearby` with `OnePricePerPeriod` → `field`
`leg2.price.nearby`; a period whose month the contract does not list →
`MonthNotListed`, `field` `leg2.periods[0]`, `period_index` 0. A refusal about
an entry built for the swap keeps the build's code and details
(`commodity_curve_build_refused`; the engine's path is
`pricing.commodity.curve_builds[i]...`, `field` is the row of that curve or
spot price, `commodity_curve` / `commodity_curve_id` and `entry_kind` name it).

Engine messages use plain field paths (`curves[0].contract.months[2]`,
`curves[0].spot.points[2]`, a quote's period `average_quotes[1].periods[0]`);
the platform maps them to the body field (`contract.months[2]`, `points[2]`,
`average_quotes[1]`).

### Smooth contract builds

`Smooth` on a contract build minimises second divided differences on the
months' last trading dates (was: by index). The seeded "Example · SYN_GAS
months, quarters and a calendar year" moves accordingly (max_sensitivity
5.8955 → 5.8177; every quote still repriced exactly); basis curves'
`max_sensitivity` now includes their bases' inputs (SYN_BAS same month 1.0 →
1.0000000000397844, a central difference).

## Linked prices (`quote_id`)

A month price or an average quote is EITHER typed (`price`) OR linked
(`quote_id`, a market-data series id); mixed curves are fine. The link is read
when the curve is built (`/v1/commodity-curves/build`, and every pricing that
builds it), at the curve's `as_of_date`, with the rule the rate curves use:
the latest value on or before that date, no older than `MD_MAX_QUOTE_AGE_DAYS`
(default 10). The value replaces the link before the engine call; the engine
never sees a series id. To read another day's values, change the curve's
`as_of_date` (or Save as); a curve still prices only at its own date.

Rules:

* a month with both `price` and `quote_id`, or an average quote with both or
  neither: 422 `validation_error`, `details[0].type` =
  `commodity_price_xor_quote_id`, `details[0].ctx` = `{field, path}` (e.g.
  `{"field": "contract.months[0]", "path": "contract.months[0].quote_id"}`);
* a link with no value at the date (series missing, deleted, no point, or too
  old): 422 `commodity_quote_resolution_failed`, ONE `details` entry per
  missing row: `quote_id` (= `canonical_id`), `as_of`, `field` (the row),
  `path` (`<field>.quote_id`), `month` or `average_quote`, `commodity_curve`
  and `commodity_curve_id` (stored curves); a value that exists but is too old
  adds `reason: "stale"` and `latest_as_of`. The engine is not called;
* a refused build on a linked row keeps its usual details (`quoted_value` is
  the value read) and adds `quote_id`, `resolved_value`, `resolved_date`; a
  linked row in `depends_on` gains its `quote_id`;
* the build response carries `resolved_quotes[]`, the price response the same
  list per entry of `commodity_curves[]`: `{field, path, quote_id, value, date,
  source, source_label, month | average_quote}` (`date` = the date of the value
  read, `source` = its stored provenance, e.g. `manual` for a value typed in the
  Quote Book or imported; `source_label` = where it comes from for people: the
  label given at import (`synthetic` for the seeded examples), else the feed's
  source tag for an ingested value, else absent / null).
  A curve with no link makes no market-data call and returns `[]`;
* the pricing trace has an `md_resolve` stage with every series read;
* a series a commodity curve links to is listed in `referenced_by` when the
  series is deleted (and `if_unused=true` refuses the delete), like the series
  rate curves use.

### Series naming

One series per contract month and one per average-quote period, price level
as is (never scaled; series `units` = `price`):

| Row | Series id | Example |
|---|---|---|
| contract month | `<CCY>.COMMOD.<CONTRACT>.FUT.<YYYY-MM>.PRICE` | `USD.COMMOD.SYN_CL.FUT.2027-01.PRICE` |
| average quote | `<CCY>.COMMOD.<CONTRACT>.AVG.<PERIOD>.PRICE` | `USD.COMMOD.SYN_GAS.AVG.2027Q2.PRICE` |

`PERIOD` = `YYYY-MM` (a month), `YYYYQn` (a quarter), `YYYYHn` (a half year)
or `YYYY` (a calendar year). `CONTRACT` = the contract id in capitals, digits
and `_`. The id fills the same six slots as every catalog id (currency,
asset class `COMMOD`, family = contract, instrument = `FUT` / `AVG`, tenor =
the period, field `PRICE`), so `POST /v1/market-data/series` and the importer
accept it. Create the series first (`POST /v1/market-data/series` with
`asset_class: "COMMOD"`, `units: "price"`), then add values (Quote Book or
`POST /v1/market-data/import`): the importer refuses values for a series that
does not exist. The link itself is matched by the literal id: any existing
series works, the rule only keeps the catalog readable.

### Example: a linked build, a missing value, a price

Build of the seeded gas-style curve (every price linked), response trimmed:

```json
{"commodity_curve_id": "7c3d5f07-2685-409f-ba30-19b464e9cc99"}
```

```json
{
  "commodity_curve_id": "7c3d5f07-2685-409f-ba30-19b464e9cc99",
  "name": "Example · SYN_GAS months, quarters and a calendar year",
  "currency": "USD", "unit": "MMBtu", "as_of_date": "2026-11-13",
  "contract": {"id": "SYN_GAS", "pricing_calendar": "WeekendsOnly", "months": [
    {"month": "2026-12", "last_trade_date": "2026-12-31", "price": 3.6},
    {"month": "2027-01", "last_trade_date": "2027-01-29", "price": 3.85},
    "..."]},
  "report": {"status": "Underdetermined", "rule": "Smooth", "unknowns": 25, "equations": 11,
             "rank": 11, "max_repricing_difference": 5.329070518200751e-15, "months": ["..."],
             "average_quotes": ["..."]},
  "resolved_quotes": [
    {"field": "contract.months[0]", "path": "contract.months[0].quote_id",
     "quote_id": "USD.COMMOD.SYN_GAS.FUT.2026-12.PRICE", "value": 3.6, "date": "2026-11-13",
     "source": "manual", "source_label": "synthetic", "month": "2026-12"},
    {"field": "average_quotes[6]", "path": "average_quotes[6].quote_id",
     "quote_id": "USD.COMMOD.SYN_GAS.AVG.2028.PRICE", "value": 3.29, "date": "2026-11-13",
     "source": "manual", "source_label": "synthetic", "average_quote": 6}]
}
```

The same build after the value of `USD.COMMOD.SYN_GAS.FUT.2027-01.PRICE` at
2026-11-13 was deleted (`DELETE /v1/market-data/series/{id}/points/2026-11-13`);
pricing a swap on that curve answers the same 422:

```json
{
  "error": "Market data has no value at 2026-11-13 for 1 linked price(s): USD.COMMOD.SYN_GAS.FUT.2027-01.PRICE (Example · SYN_GAS months, quarters and a calendar year contract.months[1]). Add the value in the Quote Book (or POST /v1/market-data/import), or type the price instead of the link.",
  "code": "commodity_quote_resolution_failed",
  "error_type": "quote_resolution_failed",
  "request_id": "a3ee3ec3dc954cd6b441de3f9b252d08",
  "details": [{"canonical_id": "USD.COMMOD.SYN_GAS.FUT.2027-01.PRICE",
               "quote_id": "USD.COMMOD.SYN_GAS.FUT.2027-01.PRICE", "as_of": "2026-11-13",
               "field": "contract.months[1]", "path": "contract.months[1].quote_id",
               "month": "2027-01",
               "commodity_curve": "Example · SYN_GAS months, quarters and a calendar year",
               "commodity_curve_id": "7c3d5f07-2685-409f-ba30-19b464e9cc99",
               "product": "commodity_swaps"}]
}
```

A refused build that depends on a linked row names the series (a typed
Q1-28 quote at 3.90 added to the same curve, whose linked Q1-28 reads 3.80):

```json
{"code": "commodity_curve_build_refused",
 "error": "curves[0].average_quotes[7]: conflicts with the other quotes: they imply 3.8, it quotes 3.9, a gap of 0.1 (it is determined by average_quotes[3])",
 "details": [{"source": "engine", "reason": "QuoteConflict", "field": "average_quotes[7]",
              "implied_value": 3.8, "quoted_value": 3.9, "gap": 0.10000000000000009,
              "depends_on": [{"average_quote": 3,
                              "quote_id": "USD.COMMOD.SYN_GAS.AVG.2028Q1.PRICE"}]}]}
```

A price response carries the values read per curve
(`commodity_curves[].resolved_quotes`, same shape): pricing the seeded swap
"Example · Front month vs spot + 0.25" by id gives
`"commodity_curves": [{"name": "Example · SYN_CL futures, fully quoted with fixings", ...,
"resolved_quotes": [{"field": "contract.months[1]", "quote_id":
"USD.COMMOD.SYN_CL.FUT.2026-12.PRICE", "value": 60.0, "date": "2026-11-13",
"source": "manual", "source_label": "synthetic", "month": "2026-12"}, "... 14 entries"]}]` and the same NPV
as with typed prices, 23978.450309136882.

### Worked example: months, quarters and a calendar year (gas / power style)

"Example · SYN_GAS months, quarters and a calendar year" (synthetic, USD per
MMBtu, as of 2026-11-13). Contract `SYN_GAS`, months Dec-26 to Dec-28, each
with its last trade date on the last weekday of its own delivery month, so an
average over a calendar month reads that month's contract for the whole
month: the report's weights confirm that Q2-27 reads exactly 2027-04 / 05 / 06
(0.3385 / 0.3231 / 0.3385, the share of pricing days). Quotes, all linked:

| Row | Series | Value |
|---|---|---|
| Dec-26, Jan-27, Feb-27, Mar-27 | `USD.COMMOD.SYN_GAS.FUT.2026-12.PRICE` ... `.2027-03.PRICE` | 3.60, 3.85, 3.70, 3.35 |
| Q2-27, Q3-27, Q4-27 | `USD.COMMOD.SYN_GAS.AVG.2027Q2.PRICE` ... `.2027Q4.PRICE` | 2.95, 3.00, 3.30 |
| Q1-28, Q2-28, Q3-28 | `USD.COMMOD.SYN_GAS.AVG.2028Q1.PRICE` ... `.2028Q3.PRICE` | 3.80, 2.95, 3.00 |
| Cal-28 | `USD.COMMOD.SYN_GAS.AVG.2028.PRICE` | 3.29 |

Q4-28 is not quoted: it is implied by Cal-28 minus the three 2028 quarters
(the usual pattern). Every 2028 quarter has 65 pricing days, so Q4-28 =
4 × 3.29 − 3.80 − 2.95 − 3.00 = 3.41, a winter quarter. Cal-28 overlaps the
quarters on purpose and is consistent with them (every quote `Used`, no
conflict). 25 months, 11 independent quotes, so the curve needs a rule.
Stored rule `Smooth`:

| Rule | Apr-27 | May-27 | Jun-27 | Sep-27 | Dec-27 | Jan-28 | Feb-28 | Mar-28 | Apr-28 | Jun-28 | Aug-28 | Oct-28 | Dec-28 | max_sensitivity |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Smooth | 3.0706 | 2.9020 | 2.8752 | 3.0445 | 3.5451 | 3.8439 | 3.9033 | 3.6655 | 3.2739 | 2.7376 | 3.0056 | 3.3036 | 3.5167 | 5.8177 |
| Flat | 2.95 | 2.95 | 2.95 | 3.00 | 3.30 | 3.80 | 3.80 | 3.80 | 2.95 | 2.95 | 3.00 | 3.41 | 3.41 | 4.0 |

Flat gives the staircase (each quarter's months at the quote, Q4-28 at the
implied 3.41); Smooth gives a seasonal curve through the same quotes, winter
above summer in both years, every month between 2.74 and 3.90 (second
differences on the last trading dates). The largest
sensitivity is the implied Q4-28: under Flat each of its months moves 4 for a
move of 1 in Cal-28 (and −1 for each 2028 quarter). Without a rule the build
is refused: `commodity_curve_build_refused`, reason `RuleRequired`, `months`
= 2027-04 ... 2028-12 (the 21 open months).

## Errors

`commodity_swap_not_found`, `commodity_curve_not_found`,
`commodity_spot_price_not_found`, `commodity_discount_curve_not_found` (404);
`commodity_invalid_request` (a reference that names nothing, two curves with
one contract id, a calendar name the engine does not know; `details[0].field`
names the body field), `commodity_currency_mismatch`,
`commodity_curve_resolution_failed` (a discount curve cannot be translated or
its quotes resolved), `pricing_as_of_mismatch`,
`commodity_quote_resolution_failed` (a linked price has no value),
`commodity_curve_build_refused`, `engine_invalid_request` (the engine refused
the swap; its text) (422); `commodity_curve_build_not_found` (404). A base in
another currency is `commodity_currency_mismatch`; an average quote on a spot
with `nearby` / roll is `validation_error` type
`commodity_spot_field_forbidden`. See [API errors](api-errors.md).

## Examples

With `QUANTRA_SEED_EXAMPLES=1` (the compose default) the seed adds, from the
engine's synthetic commodity examples: two USD discount curves (discount
factors), seven commodity curves (fully quoted with fixings; with gaps filled
linearly; months plus a quarter quote; the monthly-average strip rounded to
the cent, a fragile build with `max_sensitivity` about 8,171; the gas-style
months + quarters + calendar year above; and, engine .3, two SYN_BAS curves
priced as a basis to the SYN_CL curve: "Example · SYN_BAS basis to SYN_CL
(same month)" (a basis quote per month) and "Example · SYN_BAS basis with an
average quote on top" (basis quotes on January and March, a one-month
average quote solving February)), two spot prices ("Example · SYN_SPOT spot
price (Linear)" with forward points, and "Example · SYN_SPOT built from
monthly averages (Linear)": one priced point and four one-month average
quotes), and six swaps (fixed against the front month, fixed against the spot
price, front month against spot plus 0.25, and one fixed swap on each of the
built spot and the two basis curves: NPV 1484.783587650396,
4580.6780262300745 and 2061.247613943182 at 2026-11-13). The seed also adds three
curves ("Example · SYN_AVG calendar-month average contract", "Example ·
SYN_CL built from monthly averages (Linear fill)", "Example · SYN_BAS with a
Q1-27 spread to SYN_CL (versus base)"), three spot prices ("Example · SYN_SPOT
spot price (own holidays)", "Example · SYN_SPOT spot price (base of
SYN_SPOT_LOC)", "Example · SYN_SPOT_LOC basis to SYN_SPOT (by date, December
spread)") and six swaps: futures vs SYN_SPOT + 0.25 on each leg's own days
(27974.669284017757) and with common pricing (27769.247772749513), fixed vs
SYN_AVG one price per period (-11867.302511831746), fixed vs SYN_CL built
from monthly averages (37235.68697609007), fixed vs the SYN_BAS spread curve
(5677.313835235778) and fixed vs SYN_SPOT_LOC (1235.4767568488605). The names are
synthetic (`SYN_*`); no real benchmark is implied. They are dated 2026-11-13 and are not rolled to the
latest business day (their content is dated), so they price at As-Of
2026-11-13.

Linked and typed examples:

| Curve | Prices |
|---|---|
| SYN_CL futures, fully quoted with fixings | every month linked (`USD.COMMOD.SYN_CL.FUT.2026-12.PRICE` ... `.2028-01.PRICE`, 14 series) |
| SYN_CL monthly-average strip (fragile) | month 2027-01 linked (`USD.COMMOD.SYN_CL.FUT.2027-01.PRICE`, shared with the curve above), average quote 1 linked (`USD.COMMOD.SYN_CL.AVG.2027-01.PRICE`), the other 10 average quotes typed |
| SYN_GAS months, quarters and a calendar year | every price linked (11 series) |
| SYN_CL with gaps, SYN_Q months and quarter | typed |

The seed creates the 26 series (`asset_class` `COMMOD`, `units` `price`) and
imports their 2026-11-13 values (labelled `synthetic`; stored provenance
`manual`, the importer's rule) before the curves; it imports a value only
for a series it just created, so a value changed in the Quote Book is never
written back. An example curve seeded by an earlier version (typed) is moved
to its links by one audited PATCH (change reason "seeded commodity example:
prices linked to market-data series"), row by row and only where the typed
value still equals the series value. The linked curves build to the same
month prices, and the three swaps to the same NPVs, as the typed ones.
