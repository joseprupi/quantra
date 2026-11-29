# Market data in pricing

Where the series come from (the feeds, their terms, the jobs) is in
[market-data-sources.md](market-data-sources.md). This page is about how
pricing reads them besides quotes.

## Index fixings

A floating coupon whose period has started fixed in the past: its rate is the
index's historical fixing, never the curve's forecast. An index (`app.indices`
row, or an inline index in a pricing request) can carry its fixings two ways,
which can be combined:

* **From a market-data series** (`body.fixings_source`): pricing reads the
  series' values up to the pricing date. Nothing has to be added to the index
  as days pass; the daily ingest of the series keeps it current.
* **By hand** (`body.fixings: [{"date": "YYYY-MM-DD", "value": <decimal rate>}]`):
  each value applies on its date and **overrides the series on that date**.

```json
POST /v1/indices
{
  "name": "SOFR",
  "kind": "Overnight",
  "currency": "USD",
  "calendar": "UnitedStatesGovernmentBond",
  "day_counter": "Actual360",
  "body": {
    "fixing_days": 0,
    "fixings_source": {"kind": "series", "quote_id": "USD.RATES.FRED.SOFR.1D.RATE"},
    "fixings": [{"date": "2026-04-03", "value": 0.0366}]
  }
}
```

`fixings_source`:

| Field | | |
|---|---|---|
| `kind` | `"series"` | The only kind (default). |
| `quote_id` | required | Canonical id of a series of the market-data catalog (`GET /v1/market-data/series`). An unknown id is refused when the index is saved: 422 `fixings_series_not_found`. |
| `unit` | `"percent"` or `"decimal"`, optional | How to read the values. Default: each value's stored unit (`decimal_rate` as is, `percent` divided by 100). A series stored in another unit (an index level, a price) needs an explicit `unit`, else pricing answers 422 `fixings_source_invalid`. |
| `lag_days` | integer 0..30, default 0 | Publication lag, in published values: with `1`, the value dated D is the fixing of the previous dated value (a publisher that dates a rate by the day it publishes it). |

A malformed `fixings_source` is 422 `fixings_source_invalid` (on save and at
pricing), with the field in `details`.

### What pricing does

Every pricing path that registers an index (the per-trade routes, the
valuation runner's batches, `/v1/curve-preview`, the vol tools, the swaption's
underlying index, the FX forward's indices) resolves it the same way before
the engine request is built:

1. read the series' values dated from `as_of - FIXINGS_LOOKBACK_DAYS`
   (orchestrator setting, default 730 days) to `as_of` included;
2. convert them to decimal rates, apply the lag, leave out values dated on a
   Saturday or Sunday;
3. merge them with the manual `fixings` (manual wins on its date);
4. send the merged list as the index's fixings.

The response's `assembled_request.index.body` holds the merged `fixings` and
a `fixings_resolved` record; the pricing-history row's `request` carries the
same record for every index that read a series (`fixings_resolved:
[{index, quote_id, points, first, last, window_start, as_of, unit, lag_days,
manual_overrides, manual_only, weekend_values_skipped, sources}]`).

A coupon that needs a fixing the merged set does not hold is refused with 422
`missing_required_fixing`. When the index reads a series the message says
so: *"The index reads its fixings from series 'USD.RATES.FRED.SOFR.1D.RATE',
whose last value is dated 2026-11-19; the trade needs 2026-11-20"*, and
`details` add `fixings_series` and `series_last_date`. Load the missing value
into the series (`POST /v1/market-data/import`, or the feed's ingest), or add
it to the index's `fixings` as an override.

### Market snapshots

Freezing a market snapshot that pins an index with a `fixings_source` also
freezes that series' values over the same window (`as_of -
FIXINGS_LOOKBACK_DAYS` to `as_of`), in `app.market_snapshot_fixings`. Pricing
with the snapshot reads the fixings it froze and never the live series: a value
loaded later does not move a pinned price. The snapshot reports
`fixing_count` and, on a single read, `fixing_series` (`{canonical_id,
points, first, last}` per series); `:refreeze` re-reads them. A price reads a
frozen series on first use only (a price that reads no index series reads
none), and a valuation run reads each series once for all its trades. A P&L report's
roll pass reads the fixings frozen in the newer snapshot (they are history,
like the indices it reads at the newer version). See
[portfolio.md](portfolio.md#market-snapshots).

### The seeded indices

The seed points these indices at daily series:

| Index | Series | Publisher |
|---|---|---|
| `SONIA` | `GBP.RATES.BOE.SONIA.1D.RATE` | Bank of England (no key; only with `QUANTRA_BOE_DATA=1`, otherwise `SONIA` has no fixings source) |
| `SOFR` | `USD.RATES.FRED.SOFR.1D.RATE` | FRED (`FRED_API_KEY`) |
| `Example · ESTR with fixings (books)` | `EUR.RATES.FRED.ECBESTRVOLWGTTRMDMNRT.1D.RATE` | FRED (`FRED_API_KEY`) |
| `Example · Euribor 6M with fixings (books)` | `EUR.RATES.SYN.EURIBOR6M.1D.RATE` | **synthetic** |
| `Example · SOFR with fixings (books)` | `USD.RATES.FRED.SOFR.1D.RATE` | FRED (`FRED_API_KEY`) |

The example indices `ESTR` and `EURIBOR_6M` (what the `Example · ...` curves
and trades reference) carry no fixings source: the examples are
self-contained. A fixing dated on the pricing date replaces the curve's
forecast, also inside the curve helpers that reference the index, so a
synthetic fixing would move the example trades away from their own curve. The
`(books)` indices are created only with `QUANTRA_SEED_DEMO_BOOKS`
([portfolio.md](portfolio.md#example-books)).

The compose files load two years of these series at start (one-shot
`fixings-backfill`: `ingest --source boe_sonia,fred,synthetic_fixings
--lookback-days ${FIXINGS_BACKFILL_DAYS:-730}`); the daily jobs keep them
current (`md-ingest-boe` 17:00 with `QUANTRA_BOE_DATA=1`, `md-ingest-fred` 22:00, and
`md-ingest-synthetic-fixings` 21:15 UTC). The seed creates each series'
definition if it is missing and adds `fixings_source` to a `SONIA` or `SOFR`
index an earlier version seeded without it (its manual fixings stay).

Limits:

* **Euribor has no free daily publisher** (EMMI licenses it). Its series is
  synthetic: one value per TARGET business day around 2.15%, deterministic
  and labelled `source=synthetic`. With a licensed feed, load the real values
  into the same series id through `POST /v1/market-data/import` (or a
  connector) and remove the `md-ingest-synthetic-fixings` job.
* **Without `FRED_API_KEY`** the SOFR and ESTR series stay empty; seasoned
  trades on those indices then need manual fixings (the example books carry
  flat synthetic values for the months before they were seeded, and decay
  after that).
* **A day the index calendar fixes but the publisher did not.** The engine
  asks for a fixing on every business day of the index's calendar. SOFR has
  no value on Good Friday 2026 (3 April, a bond-market half day the
  `UnitedStatesGovernmentBond` calendar keeps open; QuantLib's
  `UnitedStates::SOFR` calendar closes it, the engine does not expose that
  calendar yet). Such a day needs a manual fixing on the index; the example
  books' SOFR index carries the previous published value on it, which is
  how the published SOFR index accrues over the day.
