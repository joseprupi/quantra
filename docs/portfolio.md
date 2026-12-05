# Portfolio: books, positions, market snapshots, valuation runs, P&L reports

Three entities group trades and freeze the market they are priced on. They
are the base for valuation runs and risk (later phases). All three are
ordinary versioned entities: owner scope, the audit trail
(`GET .../{id}/versions`), soft delete and `:restore`, `If-Match` on writes
(412 `version_mismatch`), `X-Change-Reason`, and `GET .../{id}/dependents`.
OpenAPI tags: `portfolio`, `data:books`, `data:market-snapshots`.

## Books

A book has a `name` (unique among your live books), a reporting `currency`
(ISO code), an optional `description`, an optional `parent_book_id` (books
nest: desk, book, sub-book) and `eod` (default false: the end-of-day job
values the books flagged, see [Runs](#runs)).

| Route | |
|---|---|
| `POST /v1/books` | create `{name, currency, parent_book_id?, description?}` |
| `GET /v1/books` | flat list, paged, newest first (`sort`, `deleted`) |
| `GET /v1/books?tree=true` | every live book nested under its parent (`children`), top-level books in `items` |
| `GET /v1/books/{id}` | one book |
| `PATCH /v1/books/{id}` | rename, move (`parent_book_id`, `null` = top level), currency, description |
| `DELETE /v1/books/{id}` | soft delete (`?cascade=true`, see below) |
| `POST /v1/books/{id}:restore` | restore the book (its positions and sub-books stay deleted) |

Every book in a response carries `position_count` (live positions held
directly) and `child_count` (live books directly under it).

Rules: the parent must be one of your live books (422
`parent_book_not_found`) and cannot be the book itself or one of its
sub-books (422 `book_cycle`). Deleting a book that holds positions or
sub-books is refused (409 `book_not_empty`, the details give both counts);
with `?cascade=true` its positions, every book below it and their positions
are soft-deleted in one transaction, each row with its own `delete` version.

## Positions

A position is one trade held in one book. `trade_id` is the trade's record
row: the id the product list and History show (for a trade saved from the
portal, the saved row, not the priced row it points at; any live row of the
product table is accepted). `product_kind` (`swaps_ir`,
`swaptions`, `bonds_fixed`, `bonds_floating`, `cds`, `equity_options`,
`swaps_inflation`, `fx_forwards`, `commodity_swaps`: the product table the
trade is stored in), `trade_id`, a signed `quantity` (default 1),
`external_id` and `note`. A book holds a trade at most once.

| Route | |
|---|---|
| `GET /v1/books/{id}/positions` | the book's positions, paged with filters (see [Trade lists](#trade-lists)) |
| `POST /v1/books/{id}/positions` | add `{positions: [{product_kind, trade_id, quantity?, external_id?, note?}]}` (all or none) |
| `POST /v1/books/{id}/positions:remove` | remove `{position_ids: [...]}` (soft delete, one transaction) |
| `GET / PATCH / DELETE /v1/positions/{id}` | one position; PATCH changes `quantity`, `external_id`, `note` |
| `POST /v1/positions/{id}:restore` | restore a removed position |
| `GET /v1/{product}/{trade_id}/positions` | the positions holding a trade (`/v1/swaps/ir/{id}/positions`, `/v1/commodity-swaps/{id}/positions`, ...) |

A position response adds `trade_name` (null when the trade was deleted) and
`book_name`. Adding a trade you do not have (or a deleted one) is 404
`trade_not_found` (the details list every missing one); a trade the book
already holds, or listed twice, is 409 `position_exists`. A trade's
`/dependents` lists its positions; a book's lists its positions and
sub-books.

## Market snapshots

A market snapshot is a named, frozen set of market inputs for one `as_of`:

* `items[]`: market objects pinned at an audit-trail version
  (`{kind, id, version, name}`; kinds `curve`, `curve_set`, `vol_surface`,
  `credit_curve`, `index`, `swaption_model`, `commodity_curve`,
  `commodity_spot_price`, `fx_spot`). The content of every version stays in
  the audit trail, so a later edit, date roll or delete of the object does
  not change what the snapshot holds.
* `quotes[]`: the market-data values the items link to (`quote_id`,
  `quote_ids`), resolved when the snapshot is built by the same client the
  pricing routes use: `{canonical_id, as_of, value, source}`. Commodity
  curves and spot prices read their quotes at their own `as_of_date` (as
  their pricing does); everything else at the snapshot's `as_of`.
* `fixing_count` / `fixing_series[]`: the index fixings frozen from
  market-data series. An index whose `body.fixings_source` names a series
  (see [market-data.md](market-data.md#index-fixings)) has that series'
  values frozen too, `FIXINGS_LOOKBACK_DAYS` (default 730 days) up to `as_of`
  (`fixing_series`: `{canonical_id, points, first, last}` per series, on a
  single read). Pricing with the snapshot reads these values, never the live
  series.
* `unresolved_quotes[]`: the quote ids market data could not resolve
  (`not found`, or `stale (latest value D)`); a price that reads one fails
  with the usual quote-resolution error.
* `warnings[]`: items whose own date (a curve's `reference_date`, a commodity
  curve's or spot price's `as_of_date`) is after `as_of`, each
  `{code: "snapshot_item_after_as_of", kind, id, name, field, date, as_of}`.
  The build is not refused (the snapshot pins what you have, `scope: "all"`
  would otherwise fail on any newer object); a price at the snapshot's date
  that reads such an object is refused by the usual as-of checks.
* `status` (`building` while it is written, `frozen` after; a build is one
  transaction, so a reader only sees `frozen`), `source` (`manual`, or
  `auto_eod` for the end-of-day job), `frozen_at`, `note`, `item_count`,
  `quote_count`.

| Route | |
|---|---|
| `POST /v1/market-snapshots` | build and freeze `{name, as_of, scope: "all"}` or `{name, as_of, items: [{kind, id, version?}]}` (+ `note`, `source`) |
| `GET /v1/market-snapshots` | list (`as_of`, `source`, `status` filters; `covers_book_id`: only the frozen snapshots that fully cover the book, see [Coverage](#coverage)); items and quotes left out, counts given |
| `GET /v1/market-snapshots/{id}/coverage?book_id=&include_sub_books=` | does the snapshot pin every market object the book's trades read? `{positions, covered, complete, missing_items: [{kind, id, name, positions}]}` |
| `GET /v1/market-snapshots/{id}` | one snapshot with `items` and `quotes` |
| `GET /v1/market-snapshots/{id}/items` | paged (`kind` filter) |
| `GET /v1/market-snapshots/{id}/quotes` | paged (`q`: canonical id contains) |
| `PATCH /v1/market-snapshots/{id}` | `name`, `note` only: a frozen snapshot is immutable |
| `POST /v1/market-snapshots/{id}:refreeze` | re-resolve the quotes and re-read the fixings series at the same `as_of` (items unchanged) |
| `DELETE` / `:restore` | soft delete / restore |

`scope: "all"` pins every live market object you have at its current version.
An explicit `items` list pins those (at `version`, else the current one)
plus, transitively, every live market object their content references by id
(a curve set's curves, a basis curve's base, a commodity curve's discount
curve), at the current version. An item that does not exist (or a version
that does not) is 422 `snapshot_item_not_found`. A market-data outage during
the build is the usual 502 `md_unreachable` / `md_upstream_error`; nothing
is written.

### Coverage

A trade priced on a snapshot reads every market object it references at the
version the snapshot pins; one the snapshot does not hold refuses the trade
(`snapshot_missing_item`). A snapshot built before the objects a book uses
were created (a fresh install's first end-of-day snapshot, built before the
example books were seeded) therefore refuses most of the book.
`GET /v1/market-snapshots/{id}/coverage?book_id=` says so up front: the
market objects the positions in scope (the book and, with
`include_sub_books` (default true), the books below it) reference by id in
the request of the row each prices (a portal save's priced row), plus,
transitively, what those objects reference on their current version (a
curve set's curves, a basis curve's base); against the objects the snapshot
pins: `missing_items` (each with the positions that read it), `covered`
positions, `complete`. Trades sharing a market are walked once (about 1 to
1.5 s on the 27,520-position example rates desk). An object a trade names by
anything but its id is not seen; the run's own refusal stays the backstop.

`POST /v1/runs` and `POST /v1/books/{id}:value` run the same check and refuse
an incomplete snapshot with 422 `snapshot_incomplete` (`details[0]`:
`affected_positions`, `positions`, `missing_count`, `hint` "Build a snapshot
dated ... that includes them"; then one entry per missing object) unless
`config.allow_partial: true`; the run's manifest records the `coverage`. On
the example rates desk the 2025-01-15 example snapshot (built before the
example books) misses 4 objects read by 25,501 of 27,520 positions; a run
with `allow_partial` refused exactly those 25,501 with `snapshot_missing_item`.
`GET /v1/market-snapshots?covers_book_id=` (and `q`, a name substring) lists the frozen snapshots that
pin every object the book (with its sub-books) reads, so a client can default
to the latest one that covers it.

### End of day

`backend/scripts/build_eod_snapshot.py` builds `EOD <as_of>` (`scope: "all"`,
`source: "auto_eod"`) for the default pricing date
(`GET /v1/market-data/default-as-of`, the date the examples and rolled curves
are at; `--as-of` to choose). It is idempotent:
when the date has an end-of-day snapshot whose newest one covers every book
flagged `eod` ([Coverage](#coverage)) it does nothing; when that snapshot no
longer covers them (market objects created after it, read by their
positions) it builds `EOD <as_of> #2` (`#3`...) and prints what was missing.
Several `auto_eod` snapshots of a date are allowed since migration app/0032;
the end-of-day valuation and P&L jobs use the newest of each date. In the
compose files `snapshot-eod` waits for `seed-demo-books`, so a fresh
install's first snapshot covers the seeded books. In
the compose stack it runs as the one-shot `snapshot-eod` after the date roll
on start, every evening at 21:45 UTC (ofelia job `snapshot-eod`, after the
21:30 roll), and by hand:

```bash
docker compose run --rm snapshot-eod                     # latest business day
docker compose run --rm snapshot-eod --as-of 2026-11-19  # a given day
```

With `QUANTRA_SEED_EXAMPLES=1` the seed adds `Example · Rates desk` (EUR)
holding `Example · EUR` (one example trade per product) and
`Example · Commodities` (USD, the commodity example swaps), and one
`Example · EOD <date>` snapshot (`scope: "all"`, dated the example curves'
reference date when the seed ran; the nightly roll later moves the example
curves, the snapshot keeps the versions it pinned).

## Pricing with a snapshot

Every `POST /v1/price/*` route takes an optional `market_snapshot_id`:

```json
POST /v1/price/swap/ir
{"swap_id": "…", "as_of": "2026-11-19", "market_snapshot_id": "…"}
```

* `as_of` must be the snapshot's date (422 `pricing_as_of_mismatch`).
* Every curve, curve set, vol surface, credit curve, index, swaption model,
  FX spot, commodity curve and commodity spot price the request references
  by id is read at the version the snapshot pins, never the live one. One the
  snapshot does not hold is refused: 422 `snapshot_missing_item`, the
  details name it (`kind`, `id`, `name`).
* Every quote is read from the snapshot's frozen values, never the live
  market-data catalog (a quote the snapshot does not hold is the route's
  usual quote-resolution 422). So are the fixings of an index that reads them
  from a series: the values the snapshot froze, nothing loaded later.
* Trades are read live (a position prices the trade's current version; the
  history row records which), and objects given inline in the request are
  used as given.
* The response, the pricing-history row (`market_snapshot_id` column) and
  the trace (stage `snapshot`, first) carry the snapshot id.
* Other refusals: 404 `market_snapshot_not_found`, 409
  `market_snapshot_not_frozen`, 422 `market_snapshot_conflict` (the request
  also names a quote snapshot, `snapshot_id`).

This is the reproducibility rule: the same trade version, snapshot and
engine version give the same number. Pricing the same trade without the
snapshot reads the live catalog and moves when the curves move.

How it works: one shared dependency of the pricing routes loads the snapshot
and hands the route a database engine whose reads of the market-object
tables return the pinned version (the audit-trail payload of that version),
and a market-data client that answers from the frozen quotes. The
assemblers, translators and engine encoders are the same code that prices
against the live catalog.

## Runs

A valuation run prices every position of a book (and, by default, of the books
below it) on one frozen market snapshot, and stores one result per position.
It is a job: queued by the API, executed by a runner process, with progress,
partial failure and a rerun of the failed subset.

| Route | |
|---|---|
| `POST /v1/runs` | queue `{book_id, market_snapshot_id, config?}` → 202, the run `queued` |
| `POST /v1/books/{id}:value` | the same on the latest frozen snapshot (`{market_snapshot_id?, config?}`; 422 `market_snapshot_required` when you have none) |
| `GET /v1/runs` | newest first; `book_id`, `status`, `market_snapshot_id`, `date_from` / `date_to` (on `as_of`), `kind` (`valuation` by default, `pnl_roll`, `all`), `pnl_report_id` (the passes of a [P&L report](#pl-reports)), `limit` / `offset` |
| `GET /v1/runs/{id}` | one run with `progress` (poll it while it runs) |
| `GET /v1/runs/{id}/results` | the results, paged (limit up to 1000): `status`, `product_kind`, `book_id`, `q`, `sort`; `totals` by status |
| `GET /v1/runs/{id}/summary` | NPV by currency, by product and by sub-book, counts, errors grouped by code |
| `GET /v1/runs/{id}/export.csv` | every result, in position order |
| `POST /v1/runs/{id}:cancel` | a queued run is cancelled at once; a running one stops before its next batch (409 `run_not_cancellable` once finished) |
| `POST /v1/runs/{id}:rerun-failed` | a new run over the positions whose result is `refused` or `failed` (same book, snapshot and config; `source_run_id`); 409 `run_not_finished` / `run_nothing_to_rerun`, `run_not_rerunnable` for a `pnl_roll` pass |

`config` (all optional): `include_sub_books` (default true), `batch_size`
(unset by default: the runner plans requests from the engine's workers, see
[Grouping and requests](#grouping-and-requests), at most 250 trades each,
swaptions 50 because a Bermudan on a lattice is expensive; given, at most
5000: requests of that size), `max_concurrency` (engine
requests in flight, default the `PRICING_MAX_CONCURRENCY` setting, 8 = one
engine container's workers), `include_flows` (default false: store each
trade's cash flows on its result), `products` (only these product kinds),
`allow_partial` (default false: a snapshot that does not hold every market
object the book's trades read is refused with 422 `snapshot_incomplete`, see
[Coverage](#coverage)).

A run carries `as_of` (the snapshot's date), `status` (`queued`, `running`,
`done`, `failed`, `cancelled`), `progress` `{total, done, priced, refused,
failed, timed_out, scenarios, scenario_total, scenario_done, overall_total,
overall_done}` (`total` / `done`: the positions valued once; a sensitivity run
then values every position once per scenario, `scenario_total` = `total` x
`scenarios`; a progress bar reads `overall_done` of `overall_total`, every
pass of the run), `timing` (`queued_at`, `started_at`, `finished_at`, `wall_ms`,
`trades_per_s`, `engine_requests`, `engine_ms` = time spent waiting on the
engine summed over requests, `runners`, `runner_max_rss_mb`, and
`by_product`: per product kind `path`, `trades`, `tasks`, `markets`,
`groups`, `batches`, `splits`, `engine_requests`, `task_wall_ms`,
`preflight_refused`, `preflight_probes`, `preflight_overruled`, `chunking`,
`workers`, `requests` (`count`, `trades`, `min_trades`, `max_trades`,
`engine_ms`, `max_ms`); all typed in the OpenAPI schema
`RunTiming` / `ProductTiming`),
`engine_version`, `platform_version`, `created_by` and `manifest`: the exact
inputs (the snapshot id, name, `as_of`, item and quote counts and a
`content_hash` of its pinned versions and quote values; the book, its
currency, the books and positions in scope; the config) plus, once finished,
the products priced (`batch_products`: every product;
`per_trade_products` is empty). A
run is not in the audit trail; it changes only through its runner and
`:cancel`. Another user's run is 404 `run_not_found`.

A result: `position_id`, `book_id` / `book_name`, `product_kind`, `trade_id`
(the record the position holds), `priced_trade_id` (the row priced: a portal
save's priced row), `trade_name`, `quantity`, `status` (`priced`, `refused`
= the input was refused with a typed error, `failed` = the engine or the
service failed, `timed_out` = the engine request ran past the run's engine
deadline, see [Load control](#load-control)), `npv` (the trade's NPV, as `POST /v1/price/*` returns it),
`currency` (the NPV's currency: an FX forward's reporting currency, otherwise
the trade's), `position_npv` (`npv` × `quantity`), `npv_reporting` and
`fx_rate` (`position_npv` in the book currency, with the snapshot's FX spot;
null and `fx_missing: true` when the snapshot has no rate for the pair),
`measures` (every other field the price returns: fair rate / spread, prices,
accrued, durations, greeks, leg NPVs...), `flows` (with `include_flows`),
`pricing_history_id`, `error` `{code, message, field?, details?, cause}` and
`batch_size` (the trades in the engine request that priced or refused it: 1
for a trade isolated after its batch was refused). Each
trade priced by a run writes one pricing-history row (`run_id` set; a refused
or failed trade too, with the error), as a call to its pricing route would;
no trace is recorded (the run's manifest is the reproducibility record).

`error.cause` is the reason as data, read from the code and the details so a
client never parses `message` (OpenAPI `ErrorCause`): `type` is one of
`market_object_dated` (`object_kind`, `object_name`, its `date`, the valuation
`as_of`; `relation` `differs` or `before`), `market_object_missing`
(`object_kind`, `object_id`, `object_name` looked up when the error gave only
the id, `where: snapshot` when the snapshot does not hold it), `quote_missing`
(`quote_id`, `date`, `more`), `fixing_missing` (`index`, `date`),
`invalid_market_input`, `engine_refused` (`engine_message`: the engine's text,
verbatim; `field`, `period_index`, `period`, `month` when the engine names
them), `engine_unavailable`, `timed_out`, `trade_incomplete`, `trade_invalid`,
`trade_missing`, `snapshot_item_after_as_of` or `other`. The summary's
`errors` groups carry the most frequent `cause`, `causes` (each distinct
cause with its `count`, at most 20; `causes_more` counts the rest) and
`sample_details`. P&L report lines and their top lists carry `error.cause`
too. A run also lists its snapshot's `snapshot_warnings` (objects dated after
the snapshot's date), each with `message` and `cause`.

Same inputs, same numbers: a run's NPV is the NPV `POST /v1/price/<product>`
returns for that trade by reference with `market_snapshot_id` and the
snapshot's `as_of` (checked byte for byte on 50 trades of the example books,
every product).

### The runner

`python -m quantra_orchestrator.runner` (the orchestrator image; compose
service `runner`) loops: it re-queues stale tasks, claims a queued task of a
running run, or else claims the oldest queued run and splits it into tasks,
all through `SELECT ... FOR UPDATE SKIP LOCKED` on Postgres. Several runners
(`docker compose up -d --scale runner=2`) share the tasks of one run.

* **Planning.** The positions in scope are numbered (the results' order: book
  depth, book, position) and split into tasks of one product kind each of
  `RUNNER_TASK_BATCHES` (default 8) x the request cap (250, swaptions 50, or
  the run's `batch_size`); swaption tasks are planned first (the expensive
  ones), then the largest. A runner prices up to `RUNNER_TASKS_IN_FLIGHT`
  (default 4) tasks at once; they share the run's limiter on the engine
  requests in flight.
* **Loading.** A position holds a trade record; a portal save's record points
  at its priced row (`request.appId`), which is what is priced. A trade that
  no longer exists is `refused` (`trade_not_found`). The market is the
  snapshot's: market objects at the pinned versions, quotes from the frozen
  values (the same pinning as `market_snapshot_id` on the pricing routes).
* **Every product** (IR swaps, swaptions, fixed and floating bonds, CDS,
  equity options, inflation swaps, FX forwards, commodity swaps): trades are
  grouped by market (the `pricing` block of the saved trade and the few
  top-level keys the assembler reads: index, `use_same_curve`, an equity
  option's `spot`, an inflation swap's kind, a commodity swap's leg curves
  and spot prices); each market is assembled and its quotes resolved once,
  with the pricing route's own code; each group becomes engine requests as
  [Grouping and requests](#grouping-and-requests) says (largest first), many
  trades per request (each engine request table takes a vector of trades), at
  most the run's limiter in flight. When the engine (or the request builder)
  refuses a request it is split in halves and retried, down to the single
  trade, so one bad trade never loses its request. A market that cannot be
  assembled refuses its trades with the route's error.
* **Fixing pre-flight** (IR swaps, swaptions' underlyings, floating bonds):
  before batching, the runner works out the past fixing each trade's coupons
  need at the run's date: an IBOR coupon (current or about to start) fixes
  its index's fixing days before the period start; an overnight coupon needs
  the business day before the run's date. The period comes from the saved
  trade's regular schedule (generated backward from the termination date)
  adjusted with the index calendar's business days, which the runner asks the
  engine for once per calendar and run. A trade whose needed date is after
  the index's last published fixing is refused at once with
  `missing_required_fixing` (`details[0]`: `index`, `fixing_date`,
  `last_fixing`, `preflight: true`; `batch_size` 0). Per market the first
  flagged trade is priced alone first: refused for a missing fixing confirms
  the rest; anything else overrules the pre-flight for that market (counted
  in `preflight_overruled`, the trades go to the batches). A leg with a
  lookback, lockout or observation shift, an in-arrears leg, or dates the
  runner cannot read are left to the engine; the split stays the safety net.
  On the large example rates desk priced on a day whose fixings were not
  published (11,153 trades refused), this took the run from 24,311 engine
  requests and 283 s to 129 requests and 15.6 s, with the same result on
  every position (statuses, NPVs to the last bit, and on each of the 11,126
  pre-flight refusals the fixing date the engine reported).
* **Writing.** Results and history rows are written in chunks of about 250 by
  a background writer (the engine requests never wait for the database); the
  run's progress is recounted from the results after each chunk.
* **Connections.** Each runner opens its own database pools (8 `app_rw`, 12
  `app_ro`); migration app/0026 raises the two roles' connection limits for
  the API plus four runners and the compose files set Postgres'
  `max_connections` to 200. More runners: raise both.
* **Life cycle.** A task holder heart-beats every `RUNNER_HEARTBEAT_S`
  (default 5 s); a task without a heartbeat for `RUNNER_STALE_AFTER_S`
  (default 300 s) is re-queued once (its positions that already have a result
  are skipped), a second time it fails and the run ends `failed`
  (`run_stale`). Cancellation is seen at the next heartbeat or task claim:
  queued tasks are cancelled, running ones stop before their next batch.
  The runner that finishes the last task finalises the run (counts, timing
  summed over tasks, `done` / `cancelled` / `failed`).

### Grouping and requests

How a run turns its trades into engine requests, and why.

**What the engine does with a request** (engine v0.17.1, read in its source):

* One request runs on one worker process, single-threaded: the worker builds
  the request's market once (`PricingRegistryBuilder::build`,
  `src/transport/product_endpoint.h` l. 156-172) and prices the request's
  trades one after the other (e.g. `src/evaluators/vanilla_swap_evaluator.cpp`
  l. 54).
* Bootstrapped yield curves are cached **per worker process**, in memory: an
  LRU of `QUANTRA_CURVE_CACHE_MAX_ENTRIES` (default 100) curves keyed by a
  SHA-256 of the curve's content with its quotes and fixings resolved
  (`src/market/curve_cache.h` l. 116-184, `src/market/curve_cache_key.cpp`);
  no cross-process level (the L2 hooks are empty). The shipped image enables
  it with the SABR-cube and Hull-White calibration caches (`Dockerfile`
  l. 294-296). Vol surfaces, inflation curves and models other than those
  two calibrations are rebuilt on every request. A bumped curve is never
  cached (`src/market/curve_bootstrapper.cpp` l. 308). Hits, misses and
  bootstraps are counted per process but not exposed (no `/meta` field);
  `QUANTRA_CURVE_CACHE_LOG=1` writes one line per curve to the worker logs.
* The container's Envoy spreads requests over the workers by
  `LEAST_REQUEST`, sampling `max(2, 4 x workers)` of them
  (`scripts/envoy_config.py` l. 90-95, 397-407), with no hash policy: a
  client cannot send a market to a chosen worker.

**What the runner does:** a group's market is assembled once in the runner;
each group becomes requests by `RUN_CHUNKING` (runner environment, default
`affinity`; `quantra_orchestrator.runs.chunking`):

| `RUN_CHUNKING` | requests per group of `n` trades (`W` = engine workers from `/meta` `capacity`, cap = 250, swaptions 50) |
|---|---|
| `affinity` (default) | as few as the cap allows: `ceil(n / cap)`, equal sizes (one market on as few workers as possible; parallelism from different groups and from the tasks in flight) |
| `split` | `min(n, W)`, more (a multiple of `W`) when a request would pass the cap |
| `balanced` | split one request at a time while the estimated wall drops by enough to pay one more market build, with per-request and per-trade costs fitted on the runner's timed requests |
| `fixed` | requests of the cap cut over the task's trades in order (several groups may share a request) |

Without a reported capacity (an engine before 0.17.1, `ENGINE_HTTP_URL`
unset, or `adaptive_concurrency: false`) every strategy plans as `fixed`; a
run's explicit `batch_size` keeps `fixed` with that size. Requests are sent
largest first. `timing.by_product.*` records `groups`, `chunking`, `workers`
and the request sizes.

**Measured** 2026-11-21 (example books, snapshot `Example · Books EOD
2026-11-19`, engine 0.17.1 with 8 and 2 workers, one runner, 24-core box;
cold = engine restarted before the run, warm = the same run again; bootstraps
counted from the engine's cache log):


Engine workers 8 (wall, engine requests):

| strategy | tasks in flight | multi-asset cold | multi-asset warm | rates desk cold | rates desk warm |
|---|---|---|---|---|---|
| fixed | 1 | 1.07 s, 13 req | 1.04 s, 11 req | 17.78 s, 150 req | 17.50 s, 150 req |
| fixed | 4 | 0.85 s, 14 req | 0.80 s, 11 req | 12.82 s, 150 req | 12.98 s, 150 req |
| split | 1 | 1.37 s, 90 req | 1.16 s, 88 req | 17.27 s, 200 req | 17.22 s, 200 req |
| split | 4 | 1.24 s, 91 req | 0.98 s, 88 req | 13.25 s, 200 req | 13.42 s, 200 req |
| affinity | 1 | 1.05 s, 14 req | 1.01 s, 12 req | 18.23 s, 156 req | 17.85 s, 156 req |
| affinity | 4 | 0.92 s, 14 req | 0.84 s, 12 req | 12.68 s, 156 req | 13.01 s, 156 req |
| balanced | 1 | 1.17 s, 61 req | 1.05 s, 61 req | 18.16 s, 165 req | 17.53 s, 164 req |
| balanced | 4 | 1.05 s, 62 req | 0.79 s, 55 req | 13.06 s, 165 req | 13.28 s, 164 req |

Engine workers 2 (wall, engine requests):

| strategy | tasks in flight | multi-asset cold | multi-asset warm | rates desk cold | rates desk warm |
|---|---|---|---|---|---|
| fixed | 1 | 1.10 s, 13 req | 0.94 s, 11 req | 18.71 s, 150 req | 18.40 s, 150 req |
| fixed | 4 | 0.90 s, 14 req | 0.84 s, 11 req | 14.12 s, 150 req | 14.53 s, 150 req |
| split | 1 | 1.05 s, 24 req | 0.96 s, 22 req | 18.63 s, 162 req | 19.22 s, 162 req |
| split | 4 | 0.94 s, 25 req | 0.68 s, 22 req | 14.17 s, 162 req | 14.18 s, 162 req |
| affinity | 1 | 1.10 s, 14 req | 0.89 s, 12 req | 18.98 s, 156 req | 19.04 s, 156 req |
| affinity | 4 | 0.89 s, 14 req | 0.73 s, 12 req | 14.35 s, 156 req | 14.26 s, 156 req |
| balanced | 1 | 1.06 s, 20 req | 0.90 s, 17 req | 18.82 s, 162 req | 18.57 s, 162 req |
| balanced | 4 | 0.94 s, 21 req | 0.67 s, 16 req | 14.31 s, 162 req | 14.34 s, 162 req |

`Example · Swaptions` (2,000 swaptions, 500 of them Bermudan on Hull-White,
the most engine-bound book), 4 tasks in flight, warm: 8 workers affinity
1.86 s, split 1.91 s, balanced 1.74 s, fixed 1.75 s; 2 workers 3.40 to
3.54 s for all four.

What the numbers say:

* **The curve cache does not decide anything here.** A cold run bootstraps
  25 curves on the rates desk (69 to 88 engine ms in all) against 31 to 47 s
  of engine time; the multi-asset book 13 to 32 curves, 40 to 94 ms. Cold and
  warm walls differ by run-to-run noise. Where the runner sends a market
  barely matters to the engine.
* **The engine's work per request does matter.** `split` sends 88 requests for
  the 1,000-trade book where `affinity` sends 12, and the engine works 2.3 s
  instead of 0.4 s (each request rebuilds its registry: indices, vol
  surfaces, models, and decodes / encodes): the wall does not improve
  (0.98 s vs 0.84 s at 8 workers), and the extra engine time is taken from
  other runs and users of the same engine.
* **The runner is the bottleneck, not the engine**: the rates desk takes
  barely longer on 2 workers than on 8, and no split of the groups changes
  the wall beyond noise (12.7 to 13.4 s at 8 workers,
  14.1 to 14.5 s at 2). What does change it is keeping the runner busy:
  pricing 4 tasks at once (`RUNNER_TASKS_IN_FLIGHT`) overlaps one task's
  database reads, market assembly and result writes with another's
  requests: 17.5 s → 12.8 s on the rates desk, 1.04 s → 0.78 s on the
  multi-asset book.
* `balanced` could not earn its place: the costs it fits from the runner's
  side are mostly the runner's own queueing (its swap "per-trade cost" came
  out at 7 ms against the engine's 0.84 ms), so it splits where it should
  not. It stays selectable for an engine-bound deployment.

So the default is `affinity` with 4 tasks in flight: the same wall as any
split, the least engine work. The adaptive limiter stays as the safety net
(overload: halve; it never shed load in these runs).

**Engine asks** (what the client cannot do alone): (1) the engine's own
compute time per request (and its cache hits / bootstraps) in the response
or its trailing metadata, so a cost-driven plan can use the engine's numbers
instead of the runner's latency; (2) the cache counters in `/meta` (per
worker); (3) an optional affinity knob (Envoy `hash_policy` on a request
header naming the market, ring hash or Maglev): not needed while bootstraps
cost milliseconds, it would matter for dear markets (SABR cubes, Andreasen-
Huge surfaces, calibrated models) if they were cached.

### The engine's batch client

The runner packs its large tasks with the engine's batch client
(`price_batch` of the engine's Python client `quantra_client.batch`), copied
into the image from engine tag `v0.17.5`
(`quantra_orchestrator/_vendor/quantra_client`, written by
`backend/tools/regen_engine_bindings.sh` with `QUANTRA_ENGINE_REF`; nothing
reads an engine checkout at run time). Per market group the client sends one
request, a large group split over the engine's workers, at most the run's cap
of trades per request (250, swaptions 50: `max_trades`), and packs the
requests in a pool of processes, which is where the runner spent most of its
CPU (about 43 % of it packed FlatBuffers in one thread). The runner builds
each group's request with the product's own builder and decodes each priced
chunk with the product's own decoder as it arrives (`on_result`): same bytes,
same results as the own path. A chunk the client reports failed is priced
again by the own path (halving, refusal codes as before); a chunk past the
engine deadline is marked timed out; a cancelled run sends nothing more
(`stop`); the whole batch is bounded by the engine deadline (`deadline`;
trades it leaves unsent go to the own path); the request id travels as
`x-request-id`. Task stats (`app.run_tasks.stats`) carry a `client` block.

**The rule** (`RUN_ENGINE_CLIENT`, runner environment, read per task):

| value | what the runner does |
|---|---|
| empty or `auto` (default) | the client, with the runner's packing pool, for a task of IR swaps, bonds, CDS, equity options, inflation swaps, FX forwards or commodity swaps holding at least `RUN_BATCH_POOL_MIN_TRADES` trades (default 1,000); the own path for smaller tasks, for swaptions and on a runner without a pool |
| `own` | the own path for every task (the runner's own request builder) |
| `batch` | the client for every batch of every product (below the threshold or without a pool it packs in a thread) |

**The pool.** One `BatchPool` per runner process, started at the first task
that uses it and reused (each process imports the runner once, about 2.5 s;
a pool per batch made the rates desk 45.6 s), closed when the runner stops.
Its size is `RUN_BATCH_PROCESSES` or the CPUs the runner's container may use
(its CPU affinity, capped by its cgroup quota: compose `cpus` / `cpuset`, not
the host's count), at most 16 (the best pool size in the trial on a 24-core
box). With 2 usable CPUs or fewer there is no pool and `auto` is the own
path (a runner limited to `cpus: 2` ran the rates desk in 13.2 s with no
pool process, the same results, time and memory (252 MB peak) as `own`). Each pool process holds
a copy of the runner: about 110 MB of the container's memory (130 MB
resident, part of it shared); a runner with 16 processes peaked at 1.97 GB
against 0.22 GB on the own path (rates desk). `RUN_BATCH_POOL=0` switches
the pool off; `RUN_BATCH_START_METHOD` = `forkserver` (default), `spawn` or
`fork` (`fork` can hang a runner holding a live gRPC channel);
`RUN_BATCH_SERIAL` (default `1`) lets one client call run at a time per
runner.

**Why this rule** (measured 2026-11-21 on the example books, snapshot
`Example · Books EOD 2026-11-19`, engine 0.17.3, one runner, 8 engine workers, warm, median
of 3 with min-max, 24-core box; table in [Timing](#timing)): the client gains
where tasks are large: rates desk 13.2 s → 10.2 s, EUR swaps
7.5 s → 5.4 s, USD swaps 4.1 s → 3.1 s. On engine 0.17.1 it also gained on
tasks of 1,000 trades (rates desk with `RUNNER_TASK_BATCHES=4`: 13.7 s →
10.9 s) and of 500 (`RUNNER_TASK_BATCHES=2`, threshold 500: 14.8 s → 12.2 s).
The default threshold stays at 1,000 (the default tasks of 2,000 trades and
remainders of 1,000 or more use the client): the runs with smaller tasks on
small books were taken while other processes loaded the box and decide
nothing. Swaptions stay on the own path: through the client they took 2.3 s
against 1.9 s (pre-run of the 0.17.3 client, pool of 16, every batch). Books
of small tasks (the multi-asset desk, tasks of 50 to 350) never reach the
threshold and run the
own path. The bond book (one task of 2,000 fixed bonds through the client)
is unchanged.

### Stored trade blocks

A *block* is one trade's engine table (a swap, a bond, a CDS, ...) packed alone
by the engine client's request blocks (`quantra_client.blocks`, engine 0.17.5,
vendored at the tag with the batch client; `runs/fb_blocks.py` is the only
platform module that imports it, and the platform does no FlatBuffers layout
work of its own). With `RUN_TRADE_BLOCKS=store` (the default) a run reads the
blocks of its trades from `app.trade_blocks` and assembles each engine
request from them with the client's `assemble_request`: per market, a
*template* built once (the market's `Pricing` packed alone by
`pack_market_block`, with the position of every numeric market value, and
the request root's other fields), then per request the trade blocks and the
market block copied in. The trade's saved body is not read and not
translated. A request assembled this way prices bit for bit like the one
built the usual way (proof below).

**Engine schema.** A stored block is valid only for the engine schema it was
packed for (`quantra_client.SCHEMA_HASH`). The runner reads the engine's
`schema_hash` from `GET /meta` (`ENGINE_HTTP_URL`) when it starts and when a
run starts (kept 30 s); a different or absent hash, or an unreadable `/meta`,
makes `store` behave as `off` with one warning, and
`GET /v1/books/{id}/trade-blocks` says why in `mode_reason`
(`engine_schema_mismatch: ...` / `engine_schema_unknown: ...`) next to
`schema_hash` and `engine_schema_hash`. `RUN_VERIFY_REQUESTS=1` checks every
assembled request with the client's `verify_request` before sending it (a
debugging aid, off by default).

**When a stored block is used.** Only when it is what a fresh build would
give. Its key (`block_key`) is a hash of:

* the schema key: the engine client's `SCHEMA_HASH`, the platform version and
  a builder revision (`trade_blocks.SCHEMA_KEY`). Blocks of another key
  (those stored before engine 0.17.5) are never used: they count as `stale`
  and are rebuilt by the normal write-through, which deletes a trade's rows
  of another key when it writes the new one; rows of trades never valued
  again stay until then (no migration deletes them);
* the market context the product's trade table reads (index conventions and
  float-leg frequency for swaps / swaptions / floating bonds, curve, surface,
  model and spot ids, a CDS's as_of, an inflation swap's kind,
  `trade_blocks.context`); a trade may hold blocks for several contexts
  (three at most are kept);
* the trade version: `updated_at` of the position's trade record and of the
  row it prices (a portal save's record points at its priced row), read in
  the same statement as the body and name the block was built from.

The read joins both trade rows (live, same `updated_at`): an amended trade's
or a deleted trade's block never comes back, so nothing has to happen in the
trade's write transaction. A trade whose block is missing, stale or built on
another market context is loaded and built as usual and its block written
back (write-through). Writes run in the background of the task (off the
pricing path), `INSERT ... ON CONFLICT DO NOTHING` (the key includes the trade
version, so an existing row with the same key holds the same bytes), and
delete the trade's rows of an older version or schema key (`SKIP LOCKED`);
several runners writing the same trades never wait on each other for more
than 2 s (`lock_timeout`; past it the write is dropped and logged, the next
run builds those blocks again). Beside each block the row keeps what the
runner reads without the body: the market-group key, the name, the currency
and the routing fields (the fixing pre-flight's dates and conventions, the FX
decoder's currencies, a swap's side for the P&L cash pass).

Every run kind goes through it: valuation runs, the P&L passes (roll, cash,
factor), sensitivity runs. A refused request is split in halves as before;
a single refused trade and any translation error go to the own path (its
codes); the fixing pre-flight, back-pressure, deadlines and cancel are
unchanged. `RUN_TRADE_BLOCKS=off` builds every request per run (no table
read or written).

**How requests are sent** (`RUN_BLOCKS_SEND`). `own` (default): each
assembled request on the runner's own channel, as before. `batch`: the
requests as `BlockGroup`s through the engine client's `price_batch`
(assembled on its thread; failed chunks go to the own path). Measured
(engine 0.17.5, 8 workers, one runner, warm, 3 runs, box load 4 to 6,
2026-11-22), wall seconds min / median / max: rates desk `own` 6.54 / 6.79 /
6.92, `batch` 7.62 / 7.76 / 8.32 (7.21 / 7.31 / 7.34 with
`RUN_BATCH_SERIAL=0`); multi-asset desk `own` 0.49 / 0.49 / 0.51, `batch`
0.49 / 0.50 / 0.70. `batch` is not faster, so `own` stays the default
(results equal bit for bit either way). With the previous engine client (engine
0.17.3, box load 1.4 to 3.1): rates desk 7.17 / 7.27 / 7.38, multi-asset 0.48
/ 0.53 / 0.54.

**API.** `GET /v1/books/{id}/trade-blocks` (`trades`, `current`, `stale`,
`missing`, `bytes`, `schema_key`, `last_built_at`, per product; sub-books
included) and `POST /v1/books/{id}/trade-blocks:build` (a run of kind
`block_build` on a snapshot, default the latest frozen one: builds the
missing and stale blocks of the book, writes no result; progress, `:cancel`
as any run). Every run's timing carries `blocks` (`from_store`, `built`,
`written`, `trades_loaded`, `stale`, `read_s`, `assembly_s`, `build_s`,
`write_s`, `request_bytes_total`, `response_bytes_total`; seconds summed over
tasks).

### Sensitivity runs

`POST /v1/runs` with `kind: sensitivity` and
`sensitivity: {bump_bp, mode, curve_ids}` values a book once (the base: the
run's results, as a valuation run) and once per scenario. `per_quote`: one
scenario per point of every curve the book's trades use (`curve_ids`
narrows it); `parallel`: one per curve, all its points moved together. A
point is bumped when it is a rate (deposit, FRA, OIS, swap helper `rate`;
zero and forward rate points; inflation swap helpers; cross-currency basis
`spread`), inline or linked to a market-data series; prices (futures,
bonds), FX swap points and discount factors are listed as refused scenarios
(`sensitivity_quote_not_a_rate`), never skipped. More scenarios than
`SENSITIVITY_MAX_SCENARIOS` (default 500): 422
`sensitivity_too_many_scenarios` with the count.

A scenario re-prices only the trades whose market uses the bumped curve, from
their stored blocks and the market's `Pricing` block. Per market, one build
with every bumped value set to a distinct sentinel gives the engine path of
each value (`rates.curves[<curve id>].points[<k>].point.rate`,
`inflation.inflation_curves[<id>].points[<k>].point.quote_value`;
`fb_blocks.find_values`), proven by bytes: that build packed equals the
market block with the sentinels written at those paths. A scenario then
writes its bumped values at its paths with the client's `patch_values`
(`patched`). The first patched scenario of a market is checked against a
market built with its value; any difference, a value not found or found
twice, a linked quote or a request without a `Pricing` table: the market is
built again with the bumped value for each scenario (`rebuilt`;
`RUN_SENSITIVITY_PATCH=0` on the runner rebuilds every scenario, a check of
the patching). Commodity swaps (their market is not a curve market) are not
re-priced and are counted in the summary's `unsupported`.

Bumps the engine paths would also allow, not built: a market-data quote
(`quotes[<id>].value`; today a linked quote's value is written inline into
its curve point, so one series shared by two curves moves only the bumped
curve's point), vol surface nodes
(`volatility.vol_surfaces[<id>].payload.vols[<k>]` and the SABR / SVI
parameters), credit curve spreads and hazard rates (`credit.*`), equity
spots and dividend yields, FX spots (`fx.*`), commodity prices.

**`price_only`.** Scenario requests carry the engine's `price_only`
(engine >= 0.17.5, `RUN_PRICE_ONLY=auto`, the default): the response holds
one NPV per trade (`npvs`) and no per-trade list, which is all a scenario
keeps. `RUN_PRICE_ONLY=off` asks for the full response and reads each
result's NPV. The other passes keep full responses:
the base valuation of a sensitivity run and every valuation run store
measures (fair rate, leg NPVs, greeks, CDS legs, ...) and flows per result
and the pricing-history response; the P&L cash pass needs the flows; the
P&L roll and factor passes only need NPV and currency but store their
results as ordinary run results (measures and history included), so they
stay on full responses. A refused request is still split in halves down to
the refused trade (the engine gives no per-trade refusal code, with or
without `price_only`).

**Re-queued task.** A sensitivity task writes its deltas at its end. When
its runner dies after base results were flushed, the re-queued task values
again the positions whose base result is stored but whose deltas are not
(`app.run_sensitivities`), keeps their stored base result (no second result
or history row) and prices their scenarios against the stored NPV.

Requests: one per scenario and market group of a task (at most 2,000 trades;
swaptions 50), at most the engine's workers in flight per run in a runner
(a semaphore, not the adaptive limiter: many large scenario requests queue
at the engine by design, which the limiter's latency rule reads as overload
and once cut to one request in flight). Measured on the example rates desk
(27,519 positions, 55 scenarios of which 40 run and 15 refused discount
factors, 8 engine workers, one runner, warm, 3 runs, 2026-11-22, box load 3 to
6), seconds min / median / max:

| | wall | engine (summed) | decoding | ours (assembly, patching) | response bytes |
|---|---|---|---|---|---|
| previous runner (engine 0.17.3) | 43.9 / 44.1 / 44.7 | 286 / 288 / 289 | 18.8 / 18.9 / 19.3 | 1.3 / 1.4 / 1.5 | not recorded |
| engine 0.17.5, `RUN_PRICE_ONLY=off` | 42.9 / 43.6 / 44.0 | 281 / 284 / 290 | 18.6 / 18.7 / 19.1 | 0.44 / 0.46 / 0.48 | 43.2 MB |
| engine 0.17.5, `RUN_PRICE_ONLY=auto` | 27.7 / 27.7 / 27.8 | 210 / 210 / 211 | 1.9 / 1.9 / 2.0 | 0.48 / 0.51 / 0.52 | 3.6 MB |

Requests: 279.6 MB per run in both 0.17.5 rows. The multi-asset desk: 1.0 s.

Results: per position, the scenario numbers, the scenario NPV per unit and
the delta of the position NPV (`app.run_sensitivities`, arrays, one row per
position). `delta` = scenario `position_npv` - base `position_npv` in the
trade currency for the run's bump; no FX conversion.
`GET /v1/runs/{id}/sensitivities?group_by=pillar|curve|trade|sub_book|product|currency`,
`/sensitivities/summary` (base NPV, per-curve sums, scenarios patched /
rebuilt / refused, time split) and `/sensitivities/export.csv`.

### End-of-day valuation

`backend/scripts/value_eod_books.py` queues a run for every book flagged
`eod` on the latest `auto_eod` snapshot (`--as-of`, `--snapshot-id` to choose;
`--wait` to wait for the runs). Idempotent per book and snapshot (a queued,
running or done run is kept; a failed or cancelled one is queued again). In
the compose stack it runs as the one-shot `valuation-eod` after
`snapshot-eod` on start, every evening at 22:00 UTC (ofelia job
`valuation-eod`, after the 21:45 snapshot), and by hand:

```bash
docker compose run --rm valuation-eod           # the latest end-of-day snapshot
docker compose run --rm valuation-eod --wait    # and wait for the runs
```

### Load control

How a run loads the engine, and what the runner assumes of it.

**What the engine does** (measured by the engine project):

| | engine 0.17.0 | engine 0.17.1 |
|---|---|---|
| a worker | prices one request at a time; a call to a busy worker waits inside the worker (Envoy shows nothing pending) | same, plus `max_requests`: a full cluster refuses at once |
| a full cluster | latency grows (nothing refused); Envoy's overflow answers gRPC `UNAVAILABLE` with the trailing metadata `x-envoy-overloaded: true` | gRPC `RESOURCE_EXHAUSTED` at once |
| retries | Envoy never retries a busy or overflowing call | same |
| a client timeout | the worker keeps computing (a 65,536-path note ran 4 min after a 504 at 30 s) and Envoy counts it free | same |
| capacity | not reported | `GET /meta` `capacity {workers, healthy, in_flight, pending, max_requests}`, answered by the gateway in well under a millisecond under load |

**What the runner assumes and does:**

* **Busy = back-pressure, never a trade failure.** `RESOURCE_EXHAUSTED`, or
  `UNAVAILABLE` with `x-envoy-overloaded`, is the error `engine_overloaded`
  (also 503 on the pricing routes; the engine client does not retry it). The
  runner sends the same request again after a back-off with jitter (0.2 s x
  2^attempt, capped at 5 s, x 0.5 to 1.5), up to 10 times, and only then
  marks its trades `failed` (`engine_overloaded`); `timing.by_product.*.
  backpressure` counts the re-sends. It also halves the limit (below).
* **A timeout is final.** A request past the run's engine deadline
  (`engine_timeout`) is `timed_out`, its own result status: it is not split,
  not re-sent, and does not count as back-pressure (the engine is still
  computing it). The runner's engine deadline (`RUNNER_ENGINE_TIMEOUT_S`,
  default 330 s) stays above the engine's route timeout
  (`QUANTRA_ROUTE_TIMEOUT_MS`, 300 s in the compose files), so the engine
  answers before the runner gives up. `:rerun-failed` re-prices `timed_out`
  trades on request.
* **Initial limit.** With `ENGINE_HTTP_URL` set (compose:
  `http://quantra-engine:8080`) the runner reads `/meta` once at the run's
  start: on 0.17.1 the run starts at the engine's workers (`healthy` when
  given) and `timing.concurrency.capacity` records the block; on 0.17.0 (no
  block), or unreachable, it starts at the run's `max_concurrency` (default
  `PRICING_MAX_CONCURRENCY`). After a back-off it reads `/meta` again and
  keeps the limit at or below the workers.
* **Adaptive limit** (`config.adaptive_concurrency`, default true; false keeps
  the initial limit), conservative (Envoy's own adaptive-concurrency filter
  was measured harmful: a limit of 3 with 4 free workers and 60 s to
  recover):
  - within `[1, PRICING_MAX_CONCURRENCY_CEILING]` (default 64);
  - baseline: the median latency at a concurrency of 2, over the first 10
    requests and again every 15 windows (the probe, Envoy's minRTT);
  - each request's latency is keyed by product kind, market and request
    size (rounded to a power of two), minus the runner's own event-loop lag
    (measured every 10 ms: a response that waited for the runner's Python
    loop is not the engine's latency); a key needs 3 requests in a window;
  - every 20 requests: median within 1.2x of the baseline and the limit
    reached in the window: +1; above 2x (clear latency growth, the only
    overload signal on 0.17.0): halved; an `engine_overloaded` refusal:
    halved at once (once per window);
  - `timing.concurrency` records `adaptive`, `initial`, `final`, `max`,
    `min` (2 when a probe ran), `ceiling`, `capacity` and `adjustments[]`
    (`t_ms`, `limit`, `ratio`, `reason`: `probe`, `probe done`, `latency`,
    `error engine_overloaded`, `capacity`).

**What it does today: the runner is the bottleneck.** A request's slot
covers building it in Python (FlatBuffers packing), the engine call and
decoding; the runner's CPU, not the engine, limits a run. Measured 2026-11-21
(`Example · Rates desk`, 27,509 priced): the engine is about a third busy
with one runner, and the number of requests actually waiting on the engine
(summed engine wait / wall time) stays at about 2 even with a 2-worker
engine. The controller then holds the limit near what the runner keeps in
flight (8 to 12) and does not shed: no configuration on a 24-core box made
the engine queue (batch 250 and 25, swaptions in batches of 5, engine at 2, 8
and 16 workers, 1 and 4 runners), so wall times with adaptive on and off
stayed within run-to-run noise (rates desk, 1 runner, batch 250: 20.4 s vs
20.1 s; 4 runners, batch 25: 9.3 s vs 9.4 s). Runner replicas are what scale
a run (see Timing). Known limit: with several runners on one engine each
runner probes while the others keep the engine busy, so its baseline already
includes their load.

### Timing

Measured 2026-11-21 on the example books (`QUANTRA_SEED_DEMO_BOOKS=large`,
snapshot `Example · Books EOD 2026-11-19`), one engine container (0.17.1),
Postgres 16 in Docker, 24-core box, one runner, `RUN_ENGINE_CLIENT=own`,
`affinity`, 4 tasks in flight, caps 250 / swaptions 50:

| book | engine workers | wall s (requests) | trades/s | not priced |
|---|---|---|---|---|
| `Example · Multi-asset desk` (1,000, 9 products) | 8 | 0.78 to 0.88 (12 to 15) | 1,130 to 1,290 | 50 commodity swaps refused (`pricing_as_of_mismatch`: their curves price only at 2026-11-13) |
| | 2 | 0.79 to 0.93 (12 to 14) | 1,070 to 1,260 | same |
| `Example · Rates desk` (27,519 incl. sub-books) | 8 | 12.8 to 13.1 (156) | 2,100 to 2,140 | 12 commodity swaps refused (same reason) |
| | 2 | 14.0 to 14.4 (156) | 1,910 to 1,960 | same |

Where the time goes now (cProfile of
one runner on the rates desk): about 43 % of the runner's CPU packs
FlatBuffers requests in Python (`pack_request`), the rest is the markets'
assembly and quote resolution, result decoding, the fixing pre-flight and
the result writes. More runner replicas scale a run (see the second table). Memory: a runner peaks at about 220 MB; the
API process does not take part (about 150 MB); Postgres uses 550 to 780 MB
during the writes. A run writes two rows per trade (result and history).

With the engine's batch client (same books and snapshot, engine with 8
workers, warm, median of 3 with min-max; `own` = `RUN_ENGINE_CLIENT=own`; the
default = `auto`):

| book | runners | `own` wall s | default wall s | trades through the client |
|---|---|---|---|---|
| `Example · Multi-asset desk` (1,000) | 1 | 0.65 (0.63 to 0.80) | 0.63 (0.63 to 0.78) | 0 (tasks of 50 to 350) |
| `Example · Rates desk` (27,519) | 1 | 13.2 (13.1 to 13.6) | 10.2 (9.8 to 10.4) | 25,001 |
| | 2 | 7.4 (7.2 to 7.8) | 6.2 (6.2 to 6.3) | 25,001 |
| `Example · Swaptions` (2,000) | 1 | 1.97 (1.93 to 2.13) | 2.11 (1.91 to 2.11) | 0 (swaptions stay on the own path) |
| `Example · EUR swaps` (15,000) | 1 | 7.5 (7.0 to 7.7) | 5.4 (5.4 to 5.5) | 15,000 |
| `Example · USD swaps` (8,000) | 1 | 4.1 (4.1 to 4.2) | 3.1 (3.0 to 3.1) | 8,000 |
| `Example · Bonds` (2,500) | 1 | 0.92 (0.90 to 1.07) | 0.88 (0.80 to 1.15) | 2,000 |

Multi-asset and swaptions run the same code in both columns (the gap is
run-to-run noise). The first large run after a runner starts pays the pool's
start (rates desk 13.2 s, the own path's time); later runs reuse it.

Every run of these books gives the same NPVs: all 1,000 results of the
multi-asset book (and 50 commodity swaps on a 2026-11-13 snapshot, up to 8
per request) equal `POST /v1/price/<product>` by reference with
`market_snapshot_id` to the last bit.

## P&L reports

A P&L report explains how the value of a book moved between two valuation
runs of it: run A (older) and run B (newer). It is arithmetic over the two
runs' stored results plus one more pricing pass, all done by the runner.

| Route | |
|---|---|
| `POST /v1/pnl-reports` | queue `{book_id, run_a_id, run_b_id}`, or `{book_id, snapshot_a_id, snapshot_b_id}` (the book's valuation run on each snapshot is reused when there is one, queued, running or done, else queued; `allow_partial: true` queues them on a snapshot that does not cover the book, see [Coverage](#coverage)), plus `explain_by_factor` (default false) → 202, the report `queued`. Everything is checked before a run is queued: a refusal queues nothing |
| `GET /v1/pnl-reports` | newest first; `book_id`, `status`, `run_id` (A or B), `limit` / `offset` (the list leaves out the breakdowns, top lists, waterfall and context) |
| `GET /v1/pnl-reports/{id}` | the report: `status`, `progress` (`stage` `runs` → `roll` → `finished`, the two runs' and the passes' progress: `roll.total` / `roll.done` sum the roll, cash and factor passes; `overall_done` of `overall_total` covers runs A and B and every pass, `overall_estimated` while the passes are not queued yet), and once `done` the summary below |
| `GET /v1/pnl-reports/{id}/lines` | one line per trade, paged (limit up to 1000): `status`, `category`, `product_kind`, `currency`, `book_id`, `q` (trade name or counterparty substring, a trade / priced-row id, an error code), `sort` (`seq` default, `pnl`, `pnl_reporting`, `abs_pnl`, `npv_a`, `npv_b`, `carry`, `market`, `residual`, `name`, `product_kind`, `category`, `status`, `currency`, `book`, `counterparty`; `-` descending); `totals` by status |
| `GET /v1/pnl-reports/{id}/export.csv` | every line, in order |
| `DELETE /v1/pnl-reports/{id}` | soft delete (its passes still running are cancelled) |

Refusals: 404 `book_not_found`, `run_not_found`, `market_snapshot_not_found`,
`pnl_report_not_found`; 409 `market_snapshot_not_frozen`, `pnl_run_not_usable`
(a run that failed or was cancelled); 422 `pnl_runs_not_comparable` (a run of
another book, not a valuation run, the same run twice, A dated after B; the
details name the `rule`) and `pnl_too_many_factors`. A run that fails after the
report was queued fails the report (`error.code` `pnl_run_not_usable`).

### Method

A trade's value in a run is its `position_npv` (NPV x quantity, in the
trade's currency). Trades are matched across the runs by product kind and
trade id (the record a position holds); each becomes one line:

| `category` | when | P&L |
|---|---|---|
| `new` | in B only | value B |
| `removed` | in A only | - value A |
| `amended` | in both, but another priced row, trade version (from its pricing-history row), quantity or currency | value B - value A (`error.code` `trade_amended` lists what changed) |
| `common` | in both, unchanged | value B - value A + cash, explained below |

For the common trades the runner prices one more pass, the **roll**: a run of
kind `pnl_roll` over B's positions of the common trades priced in both runs,
on snapshot A at B's date. Every curve, surface, credit curve, FX spot and
model keeps the version snapshot A pins (a curve keeps its reference date),
every quote the value snapshot A froze (answered at B's date too); the
**indices are read at snapshot B's version, and the fixings an index reads
from a market-data series are those snapshot B froze** (`runs.pin`
`fixings_from`): an index holds the fixings, and
a fixing published between the two dates is history, not market, without
which a floating or overnight trade cannot be priced at B's date at all. With
R the roll value and C the **cash** the trade settled in (A, B] (below):

* `cash` = C: coupons, redemptions and settlements paid in the window, from
  the holder's side (received +, paid -), x quantity;
* `carry` = R - value A + C: what the passage of time does on an unchanged
  market (accrual, roll-down along the curves, a fixing between the dates
  replacing its forecast). A coupon paid between the dates is in value A and
  no longer in R; adding it back leaves accrual and roll-down;
* `market` = value B - R: what the market changes between the snapshots do;
* `residual` = value B - value A + C for a common trade the roll did not
  price (refused or failed: the line's `status` is `residual`, its `error`
  the reason, `side: "roll"`); 0 on the explained lines.

P&L = value B - value A + C = carry + market exactly on every explained line
(the two legs telescope through R). A line whose value A or B is missing (the
trade was refused or failed in that run) has `status` `excluded`, no P&L, and
its `error` from the side that has no value (`side` `A` / `B`); its effect on
the NPVs is the `unpriced` leg ((value B or 0) - (value A or 0)). The cash left
the positions' value, so in every currency

    P&L           = carry + market + new + removed + amended + residual
    NPV B - NPV A = P&L - cash + unpriced

(the waterfall's `cash_settled` step is - cash).

**Cash.** The runner prices one more pass, the **cash pass**: a `pnl_roll`
run on snapshot A at A's date with the trades' flows (`pin: {cash_window:
{after: A, until: B}}`), over the common trades that may settle something in
the window. That set is read off the saved trades' schedules (an unadjusted
regular schedule generated backward from the termination date, every date
within a week of the window; a trade whose dates or frequency cannot be read
is included), so on a one-day window it is a few percent of the book. The
roll cannot carry these flows: at B's date the engine no longer returns a
flow paid by then. For each trade the pass keeps only the signed sum
(`measures.cash`, `measures.cash_flows`), not the flows; its pricing-history
rows hold the response without the flow lists (`cash_window`, `cash`). A
common trade outside the set settled nothing (`cash` 0). Conventions per
product (the result fields the engine returns):

| product | cash in (A, B] |
|---|---|
| `swaps_ir` (IBOR, overnight) | `fixed_leg_flows` and `floating_leg_flows` by `payment_date` (coupons, notional exchanges): a `Payer` pays the fixed leg and receives the floating leg, a `Receiver` the opposite |
| `bonds_fixed`, `bonds_floating` | every `cashflows` entry (coupons, coupons already fixed, redemption, amortisation), received; payment date = the notional flow's `date` or the coupon's `accrual_end_date` |
| `commodity_swaps` | every leg's `flows` by `payment_date`; the leg's direction is the sign of its NPV against the sum of its flows' present values |
| `fx_forwards` | a forward whose `maturity_date` is in the window settles its value, taken as its value at A's date (the response has no settlement amounts) |
| `swaptions` | 0 (nothing settles before exercise; an exercise between the dates is not modelled) |
| `cds`, `swaps_inflation`, `equity_options` | not available: the engine response holds no flows or settlement amount (a CDS premium, an inflation swap's maturity payment, an option's expiry payoff). `cash` null, the line's carry is R - value A, `counts.cash_not_available` counts them |

The bond pricing responses (`POST /v1/price/bonds/fixed`,
`/v1/price/bonds/floating`) now carry the engine's `cashflows` too (they were
always empty): `[{flow_type: FlowInterest | FlowPastInterest | FlowNotional,
flow: {...}}]`.

**Factor split** (`explain_by_factor: true`): the market move of the common
trades split by market object. The report compares the two snapshots over
the market objects the book's positions read (as [Coverage](#coverage) finds
them: a scope-all snapshot pins every object of the owner, most unrelated to
the book): an object is changed when it is pinned at another version, only in B (`added`),
only in A (`removed`), or at the same version with a quote it references
frozen at another value (`quotes_moved`). For each changed object present in
B (indices excluded: they are in the roll already) the runner prices one more
pass: the roll with only that object at its B version and its quotes at B's
values. Factor f = R_f - R per line; the summary's `cross_term` = market move
- the sum of the factors (what the objects do together, and the lines a factor
pass did not price, `factor_lines_missing`). At most 20 such objects (each is
one more pass over the common trades); more is refused at creation with 422
`pnl_too_many_factors` (the details give the count).

**Reporting currency.** Every amount is converted to the book's currency with
the FX spots of snapshot B (a pinned FX spot's rate, or its quote's frozen
value; the inverse pair is used when only the other direction is pinned), the
same table for A, B, the roll and every leg, so the explain adds up in the
book currency too (moving FX rates are not split out: there is no FX
translation leg). A line whose currency has no rate keeps its amounts in its
own currency (`fx_missing` on the line); the report then has `fx_missing:
true`, `fx_missing_currencies`, null reporting totals, explain and waterfall,
and the per-currency totals only.

### The report

`GET /v1/pnl-reports/{id}` once `done`:

* `reporting_currency`, `fx_missing`, `fx_missing_currencies`;
* `totals`: `npv_a`, `npv_b`, `pnl` in the reporting currency, and
  `by_currency` `{CCY: {npv_a, npv_b, pnl, carry, market, new, removed,
  amended, residual, unpriced}}`;
* `explain` (reporting currency): the same legs, `factors[]` (`key`, `kind`,
  `id`, `name`, `change`, `version_a`, `version_b`, `quotes_moved`, `pnl`),
  `cross_term`, `factor_lines_missing`;
* `waterfall`: `npv_a`, `carry`, `market` (or one step per factor and
  `cross_term`), `new`, `removed`, `amended`, `residual`, `cash_settled`
  (- cash), `unpriced`, `npv_b`;
* `counts`: lines, common / new / removed / amended, ok / residual /
  excluded, fx_missing, cash_not_available;
* `breakdowns`: `by_book` (sub-books), `by_product`, `by_currency`,
  `by_counterparty` (the trade summary's counterparty), each bucket `{key,
  name, count, ok, residual_count, excluded, pnl_reporting, legs_reporting,
  pnl_by_currency, fx_missing}`, largest P&L first;
* `top_movers`: the 20 explained lines with the largest P&L, with their NPVs,
  legs and `driver` (the leg that drives the line: `carry`, `market`, or
  `market:<factor key>` with the factor split, the category for a new /
  removed / amended trade, `residual`);
* `top_refused`: the 10 residual or excluded lines with the largest values,
  with their reasons;
* `context`: the book, both snapshots (`id`, `name`, `as_of`,
  `content_hash`, item and quote counts), `market_changes[]` (`kind`, `id`,
  `name`, `change`, `version_a`, `version_b`, `quotes_moved`,
  `moved_quote_ids` (first 10), `in_roll`), `quotes_moved` (frozen values that
  differ) out of `quotes_compared`, `referenced_objects` (the market objects
  the book reads: `market_changes` lists only those), `roll_pin` (the indices
  the roll reads at B's version), `fx_rates` (per line currency, the rate
  used), the runs (A, B, roll, cash: id, `as_of`, who, engine version; their
  live status is in `progress.runs`), `include_sub_books`,
  engine and platform versions, who and when;
* `roll_run_id`, `cash_run_id`, `factor_runs[]` (each factor's `run_id` and the `pin` it
  priced with), `timing` (`queued_at`, `started_at`, `runs_ready_at`,
  `roll_queued_at`, `finished_at`, `roll_wall_ms`, `cash_wall_ms`, `factor_wall_ms`,
  `compute_ms`, `wall_ms`).

A line (`/lines`): `seq`, `category`, `status`, `position_a_id` /
`position_b_id`, `book_id` / `book_name`, `product_kind`, `trade_id`,
`priced_trade_id`, `trade_name`, `counterparty`, `currency`, `quantity_a` /
`quantity_b`, `npv_a`, `npv_b`, `npv_roll`, `pnl`, `carry`, `market`,
`residual`, `cash`, `fx_rate`, `fx_missing`, `pnl_reporting`, `carry_reporting`,
`market_reporting`, `residual_reporting`, `cash_reporting`, `factors` (`{by_factor: {key:
amount}, cross_term}`), `driver`, `error`, `pricing_history_a_id` /
`pricing_history_b_id`.

### How the runner computes it

The roll and factor passes are runs (kind `pnl_roll`, `pnl_report_id` set,
`as_of` = B's date, `market_snapshot_id` = A, `pin` = how the snapshot is
altered: `{overrides: [{kind, id, version}], quotes_from: {snapshot_id,
canonical_ids}}`); the runner's task executor prices them like any run
(batch products grouped by market, the others through their route with the
derived market handed in directly). Every runner poll also steps the active
reports, one transaction per step with the report row locked (`FOR UPDATE
SKIP LOCKED`): when runs A and B are done it queues the passes; when the
passes are finished (done, failed or cancelled) it reads the four sets of
results, computes the lines and the summary and writes them in the same
transaction. The passes write pricing-history rows like any run (`run_id`,
`as_of` B, `market_snapshot_id` A).

### End-of-day P&L

`backend/scripts/pnl_eod_reports.py` queues, for every book flagged `eod`,
the report between its runs on the last two `auto_eod` snapshots (`--as-of`
chooses B's date; `--wait` waits for the reports). Idempotent per pair of runs
(a report that is not `failed` is kept); a book without a run on either
snapshot is skipped with a line. A report can be queued while its runs still
price. In the compose stack it runs as the one-shot `pnl-eod` after
`valuation-eod` on start, every evening at 22:15 UTC (ofelia job `pnl-eod`,
after `valuation-eod` at 22:00), and by hand:

```bash
docker compose run --rm pnl-eod           # the last two end-of-day snapshots
docker compose run --rm pnl-eod --wait    # and wait for the reports
```

### Measurements

2026-11-21, `QUANTRA_SEED_DEMO_BOOKS=large`, one engine container (0.17.0),
one runner, 24-core box. Book `Example · Rates desk` (27,519 positions),
snapshot A = `Example · Books EOD 2026-11-19`; then the EUR ESTR discount
example curve moved +5 bp parallel (every helper quote), 3 EUR swaps added to
and 2 removed from `Example · EUR swaps`, the 2026-11-19 fixing published on
the three example indices, snapshot B on 2026-11-20 (scope all).

| | wall s | engine requests |
|---|---|---|
| run A (27,519 trades) | 16.9 | 149 |
| run B (27,520 trades) | 17.2 | 153 |
| roll pass (27,505 common trades) | 17.0 | 150 |
| cash pass (1,559 of the 27,505 common trades may settle on 2026-11-20) | 2.9 | 11 |
| report computation (27,522 lines) | 4.8 | |
| report, `POST` to `done` (runs A and B reused) | 32.7 | |
| factor split: 2 more passes (2 changed curves) | 35.1 | |

Result: 27,510 lines explained, 12 excluded (the commodity swaps, refused in
both runs: their curves price only on their own date), residual 0. P&L
-219,050,012 EUR = carry +723,925 (of which cash +13,339,505 received on 133
trades) + market -237,798,352 + new 1,059,577 + removed 16,964,838; 3 lines
without cash (the CDS, inflation swap and equity option). With the factor
split the whole market move is the EUR discount curve, the USD Treasury curve
(11 quotes moved, no trade of the book reads it) 0, cross term 0. A cash pass
over all 27,505 common trades (no schedule filter) gave the same cash on
every line (45 s instead of 2.9 s).

Checks: on 20 EUR swaps the market leg equals five times a hand DV01 (central
difference of the same curve at +-1 bp, priced through `POST
/v1/price/swap/ir` at B's date) within 0.03 % to 0.29 % (convexity; sum
46,124 vs 46,241), and the roll and B values equal those hand prices at +0 /
+5 bp to the last bit. On 600 EUR swaps the carry (with the cash) has the
sign of the one-day accrual N x (L - K) / 360 on 409 (68 %), all 4 with a
coupon paid on 2026-11-20 included; payers carry +89,091 against an accrual
of +44,726, receivers -76,805 against -29,015 (the rest is roll-down on the
example curves; median carry / accrual 0.25). Without the cash leg the same
payers showed -865,187: the +954,278 of coupons received left their value. Without the 2026-11-19 fixings (no new fixings in B), run B refused
11,153 trades (`missing_required_fixing`) and the report shows them as
excluded.

## Valuations per trade

Every pricing of a saved trade by reference writes one row of
`app.pricing_history`: Price on the trade page (while the trade is saved and
not edited, the page prices it by id) and every valuation run of a book that
holds it. `GET /v1/{product}/{id}/valuations` reads them back, so one trade
shows its NPV on every date it was valued.

| Parameter | |
|---|---|
| `from` / `to` | on `as_of`, inclusive |
| `source` | `run`, `manual` or `all` (default) |
| `latest` | `true`: one row per `as_of` and run (the last Price of a day; every run kept) |
| `sort` | `as_of`, `priced_at` or `npv`, `-` for descending; default `-as_of` (then newest written first) |
| `limit` / `offset` | up to 1000 rows, default 200 |

A row: `history_id`, `as_of`, `priced_at`, `status` (`priced`, `refused`,
`failed`: from the stored response; a 4xx is `refused`), `npv`, `currency`
(the result's, else the trade's), `previous_as_of` and `change` (vs the last
priced row of the closest earlier `as_of` within the filters), `measures`
(every other field of the result, cash flows left out), `error` (`code`,
`message`, `details`), `source`, `run_id` / `run_status` / `book_id` /
`book_name` / `engine_version` for a run, `market_snapshot_id` /
`snapshot_name`, `trade_version` (the audit-trail version priced),
`priced_trade_id` and `request_id` (the trace of a Price call, for
Investigate; runs record none). `summary`: `count`, `priced` / `refused` /
`failed`, `first_as_of` / `last_as_of`, `last_npv` / `last_npv_as_of` /
`last_currency` (the last priced row: latest `as_of`, then latest written) and `previous_as_of` / `previous_npv` /
`change`.

A portal save (a record row whose `request.appId` names its priced row)
resolves to the priced row, the rule of the trade lists; asking with either id
gives the same rows. 404 `trade_not_found` when the trade is not the caller's.
Inline pricing calls (a trade edited and not saved) name no trade and do not
appear. The read is an index range scan on `(trade_entity_type,
trade_entity_id, as_of)` (migration app/0028).

## Trade lists

The list route of every product table (`GET /v1/swaps/ir`, `/v1/swaptions`,
`/v1/bonds/fixed`, `/v1/bonds/floating`, `/v1/cds`, `/v1/equity-options`,
`/v1/swaps/inflation`, `/v1/fx-forwards`, `/v1/commodity-swaps`), a book's
positions and `GET /v1/trades/search` hold tens of thousands of trades: they
filter, sort and count in the database and return one page.

### The trade summary

Each product row carries a summary the database writes from the trade (a
trigger, on every insert and update; never written by a client):

| Field | From |
|---|---|
| `display_name` | a portal save's display name (`request.name`), else `name` |
| `trade_ref`, `external_id`, `counterparty`, `trade_date` | `trade_info` (below), else the request's `trade_info`, `trade_ref` / `trade_id`, `external_id`, `counterparty`, `trade_date` keys (an equity option's `option.trade_id`) |
| `currency` | the trade's own currency field (FX forward: base currency), else the currency of the index, curve set, discount curve, first curve or credit curve its `pricing` references (commodity swap: its discount curve) |
| `notional` | notional; a bond's face amount; an equity option's quantity x multiplier x strike; an FX forward's base notional; a commodity swap's first-leg quantity |
| `start`, `maturity` | effective / issue date and termination / maturity / expiry / delivery date (a commodity swap: its periods) |
| `summary_line` | one descriptive line, e.g. `Payer 2.5% vs EURIBOR_6M`, `European Payer 2.4% vs EURIBOR_6M exercise 2027-01-15`, `5.25% Semiannual`, `EURIBOR_6M + 50.0 bp`, `Protection buyer 100.0 bp`, `European Call K 100.0`, `Payer 2.17% zero coupon on EUHICP_EXAMPLE`, `Buy EUR/USD @ 1.095`, `Receive fixed 60.5 / Pay futures` |

`trade_info` is a writable object on every product (`POST` / `PATCH`
`{..., "trade_info": {"trade_ref": "IRS-2026-000123", "external_id":
"FO-48213977", "counterparty": "...", "trade_date": "2026-11-18"}}`); it is
part of the audit trail, the summary is not.

A trade saved from the portal is a trade record (`request.__wrapper__`, the
row the editor opens) plus a priced row (`request.appId`): the record takes
`currency`, `notional`, dates and `summary_line` from its priced row (an
update of the priced row reaches the record without changing its
`updated_at`), and the priced row is not listed (`include_graph_rows=true`
lists it).

### List parameters

`GET /v1/{product}`:

| Parameter | |
|---|---|
| `q` | case-insensitive substring of the display name, trade ref, external id, counterparty, summary line (and a bond's `isin` / `cusip`), or the stored `name` exactly (a portal save's route key); `%` and `_` are literal. A row id finds that row; a priced row's id finds the portal save pointing at it |
| `book_id` | trades with a live position in that book; `include_sub_books=true` adds the books below it (404 `book_not_found`) |
| `currency` | ISO code |
| `maturity_from`, `maturity_to` | inclusive dates on `maturity` |
| `created_from`, `created_to` | inclusive UTC days on `created_at` |
| `sort` | `name` (the display name), `created_at` (default, newest first), `updated_at`, `maturity`, `notional`, `currency`, `trade_ref`, `trade_date`; `-` for descending |
| `limit`, `offset` | page (limit up to 200) |
| `fields=summary` | rows without the trade JSON (`request` is `{}`; a commodity swap keeps its legs) |
| `deleted` | `exclude` (default), `include`, `only` |

Every row carries the summary, `books` (`[{id, name}]`, the live books
holding it) and `book_ids`. `page` adds `total` (the matching rows) and
`total_exact` (false when `total` is the 100,000 cap, a lower bound).

`GET /v1/books/{id}/positions` takes `q` (also the position's own external id,
or a position / trade / priced-row id), `currency`, `product_kind`,
`include_sub_books`, `sort` (`created_at` default oldest first, `updated_at`,
`quantity`, `name`, `maturity`, `notional`, `currency`, `trade_ref`,
`product_kind`) and `limit` (up to 1000) / `offset`; each position adds `trade`
(the summary) and `page.total`.

`GET /v1/trades/search` searches every product table at once and returns
summary rows (`product_kind`, `id`, `name`, the summary, `books`):
`q`, `product_kind` (repeatable), `currency`, `maturity_from` / `maturity_to`,
`book_id` (+ `include_sub_books`), `not_in_book_id` (the trades a book does not
hold yet: the pick-trades dialog), `sort` (default `name`), `limit` (up to
200) / `offset`. It reads the view `app.trade_summaries`.

Indexes (migration app/0025): per product table, partial btrees over the
listed live rows on `(owner_uid, display_name)`, `(owner_uid, maturity_date)`,
`(owner_uid, currency)`, `(owner_uid, notional)`, `(owner_uid, created_at)`,
`(owner_uid, updated_at)` (each with `id`), a trigram index on the search text
when `pg_trgm` is available (else `q` scans), plus `(owner_uid, deleted_at)`
for deleted rows. A page is chosen on the index first and the rows are read
for that page only, so a deep offset costs index entries, not rows.

## Example books

`QUANTRA_SEED_DEMO_BOOKS` (`docker compose` one-shot `seed-demo-books`, or
`python scripts/seed_demo_books.py --size small|large` with
`QUANTRA_ORCH_URL` and `POSTGRES_DSN_APP_RW`) seeds books at scale on the
example market data (needs `QUANTRA_SEED_EXAMPLES=1`):

* `small`: `Example · Multi-asset desk`, 1,000 trades: 350 IR swaps (EUR vs
  Euribor 6M and ESTR, USD vs SOFR), 150 bonds (fixed and floating), 100 CDS,
  100 swaptions, 100 EUR/USD FX forwards, 50 zero-coupon inflation swaps, 100
  equity options, 50 commodity swaps (copies of the commodity examples);
* `large`: also, under `Example · Rates desk`, `Example · EUR swaps` (12,000 IRS
  vs Euribor 6M + 3,000 vs ESTR), `Example · USD swaps` (8,000 vs SOFR),
  `Example · Swaptions` (1,500 European + 500 Bermudan on a Hull-White lattice)
  and `Example · Bonds` (2,000 fixed + 500 floating): 28,500 trades.

Trades have trade refs (`IRS-2025-000123`), external ids, thirty fictional
counterparties, trade dates over the three years before the example curves'
date, tenors of 1 to 30 years (2, 5 and 10 most frequent), notionals of 1 to
500 million in round amounts, fixed rates within 150 bp of the example curve
(par of the pillars), payer and receiver half each; all numbers synthetic.
Products the portal edits are written as the portal saves them (a trade record
with its form + a priced row), so the editors open them; FX forwards and
commodity swaps are single rows. The seed adds what a seasoned trade needs:
`Example · ESTR / Euribor 6M / SOFR with fixings (books)`, copies of the
example indices that read their fixings from market-data series (FRED ESTR
and SOFR, the synthetic Euribor 6M series; the example indices themselves
read none, so the example trades stay on their own curves; see
[market-data.md](market-data.md#index-fixings)) plus manual fixings only where
the series has no value (flat at the example curve's short rate before the
series starts, all 13 months before the date when it is empty, e.g. without
`FRED_API_KEY`; the previous published value on a day the index calendar fixes
and the publisher did not), `Example · EUR/USD spot (synthetic 1.0850)`, `Example · Hull-White
lattice (synthetic a 3%, sigma 1%)`, and after the trades the snapshot
`Example · Books EOD <date>`. Inflation swaps start a week after the date (no
CPI history is seeded); commodity swaps copy the rolling commodity examples
(a synthetic contract rebuilt at the examples' date).

**Later dates.** The trades that would stop pricing as dates pass roll with
the examples: FX forwards (they would mature), zero-coupon inflation swaps
(they read the CPI fixings of the example index, which roll with the
examples) and fixed bonds (they would mature) carry the examples' roll marker
and the creation reason `seeded example book (rolled daily)`;
`roll-curve-dates` registers them (`app.managed_entities`, role
`example_book`) and moves their dates with the examples every day, with an
audit version per row. Commodity swaps roll with their contract. The seasoned
swaps, bonds, CDS, swaptions and options keep their dates: the fixings of the
new days come from the series as the daily jobs load them (a snapshot built
that day freezes them). Without `FRED_API_KEY` the SOFR and ESTR series stay
empty and the seasoned trades on them need fixings for every day after the
seed. Valued on a snapshot taken at a later date (the daily end-of-day
snapshot), the books price every trade; a snapshot taken before a roll keeps
the market of its date, so the rolled trades may not price on it. Measured
2026-12-05: books seeded at 2026-06-03, examples rolled to 2026-12-03, a
snapshot of that day: `Example · Multi-asset desk` 1,000 of 1,000,
`Example · EUR` 7 of 7, `Example · Commodities` 3 of 3.

**Books written by an older seed** (0.12.0 and earlier: dated commodity
swaps, forwards and inflation swaps that do not roll) are rebuilt by the
same one-shot: a book is rebuilt when it holds a position created by the
seed whose trade, of a rolling kind, was not created with the rolling reason.
The rebuild keeps the book (runs and P&L reports keep pointing at it),
soft-deletes the positions the seed created there and their trades (record
and priced row) when the seed created them, never an `Example · ...` trade
and never a trade another live position holds, with a version reason
`example book rebuilt by a newer seed`, then writes the current trades and a
snapshot `Example · Books EOD <date> (rebuilt)`. Positions and trades someone
else added to an example book stay. Deleted rows stay readable in their
history and in the runs that valued them.

Writes go through the repository (`CrudRepository.bulk_insert_in`), one
transaction per 1,000 trades with their positions and audit versions. On the
reference box (24 cores, Postgres 16 in Docker) `large` writes in about 40 s
(57,000 product rows with records and priced rows, 28,500 positions). The seed is
idempotent per book; `--verify N` prices N trades per product after seeding.
