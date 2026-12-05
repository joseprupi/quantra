# Architecture

```
                         browser (portal: React, served by nginx)
                                     │  same origin: /v1/*, /auth/*, /_md/*
                                     ▼
 ┌────────────────┐   gRPC    ┌──────────────┐   HTTP    ┌──────────────┐
 │ pricing engine │◀──────────│ orchestrator │──────────▶│ market_data  │
 │ (quantraserver,│FlatBuffers│  (FastAPI)   │           │ (read-only)  │
 │  C++/QuantLib) │           └──────┬───────┘           └──────┬───────┘
 │  stateless     │                  │ app.* read/write         │ md.* read
 └────────────────┘                  │ md.* write (imports)     │
                                     ▼                          ▼
                     ┌───────────────────────────────────────────────┐
                     │ Postgres: app.* (user data, history, traces)  │
                     │           md.*  (series catalogue, quotes)    │
                     └───────────────────────────────────────────────┘
                                     ▲ md.* write, app.* roll job
                              ┌──────┴───────┐
   public feeds ─────────────▶│ md_ingester  │  (one-shot jobs, run by cron)
                              └──────────────┘
```

| Component | Code | Role |
|---|---|---|
| Portal | `frontend/` | Single-page app. nginx serves it and proxies `/v1/` and `/auth/` to the orchestrator and `/_md/` to market_data, so the browser talks to one origin. |
| Orchestrator | `backend/services/orchestrator` | The API. Stores user entities (curves, indices, surfaces, models, option sheets, trades) with version history, assembles pricing requests, resolves market data, calls the engine, records pricing history and traces. |
| market_data | `backend/services/market_data` | Read-only service over `md.*`: series catalogue, series history, quote resolution at a date. |
| md_ingester | `backend/services/md_ingester` | Command-line jobs that load public feeds into `md.*`, roll the reference date of data-backed curves, and import option-quote files. |
| Pricing engine | separate repository | Stateless gRPC server; receives a complete request, returns prices. |
| Shared library | `backend/packages/common` | Settings, logging, database engines, the engine client and its generated bindings. |

## Rules the code relies on

These are referred to by name in code comments and tests.

**Engine statelessness.** The engine never reads the database or the
market-data service. Every request the orchestrator sends is self-contained:
curves, indices, fixings, surfaces and quote values are all inline. This is
what lets several engine processes serve requests in parallel (QuantLib is
not thread-safe; concurrency comes from fanning calls out across processes).

**Server-side quote resolution.** Clients refer to market data by series id
(`{"quote_id": "GBP.RATES.BOE.OIS.5Y.PAR"}`); the orchestrator replaces each
reference with the value at the pricing date before calling the engine. The
engine never sees an id, and the browser never computes a price input.

**Single entry point.** The browser talks only to its own origin; nginx
forwards to the orchestrator (all reads and writes) and to market_data
(catalogue and history reads for display). Nothing in the browser talks to
the engine or the database.

**Owner scoping.** Every row in `app.*` belongs to an owner (`owner_uid`), and
every query filters on it in one place (the shared repository class). A row
owned by someone else answers 404, never 403, so its existence is not
revealed. In single-user mode there is one owner.

**One writer per schema.** Four database roles separate the two schemas:
`app_rw` / `app_ro` for user data and `md_rw` / `md_ro` for market data. The
request path reads with the read-only roles; `md_rw` is used by the ingester
and by the explicit import and series routes.

**Append-only history.** Pricing history and entity versions are never
updated or deleted. Every create, change, delete and restore of an entity
writes a full snapshot to `app.entity_versions` with the actor and an
optional reason; market-data series definitions have the same history in
`md.series_versions`.

**Soft delete and restore.** Deleting an entity sets `deleted_at`; lists hide
it; `POST /v1/<entity>/<id>:restore` brings it back unless an active entity
already uses the name (409 `name_conflict`). Market-data series behave the
same way (`/v1/market-data/series/<id>:restore`); a deleted series keeps its
values but no longer resolves.

**Error envelope.** Every error response is JSON
`{"error": ..., "code": ..., "request_id": ..., "details": ...}`. Clients
branch on `code`; `error` is for people. Pricing errors also carry
`error_type`, the same for the same condition on every product
([api-errors.md](api-errors.md)). The `request_id` matches the
`X-Request-Id` response header and the trace at `/v1/traces/{request_id}`.

## Pricing a trade

1. The portal sends `POST /v1/price/<product>` with the trade and references
   to saved curves, indices, surfaces and models (or inline definitions).
2. The orchestrator loads the referenced entities (owner-scoped), collects
   every quote reference, resolves them at the pricing date through
   market_data, and translates the request into the engine's FlatBuffers
   schema.
3. The engine bootstraps the curves and prices the trade.
4. The orchestrator returns the result, writes a row to the pricing history,
   and keeps a trace of each stage (input, loaded entities, the decoded
   engine request, the engine response) for the Investigate page.

## Market data flow

`md_ingester` jobs fetch each feed and write normalised quotes to
`md.quote_points` under canonical series ids (for example
`USD.RATES.UST.OFFICIAL.10Y.PAR`). The `roll-curve-dates` job then moves the
reference date of curves built on those series (and of the example
entities) to one shared date: the latest day on which every loaded curve
family (US Treasury; Bank of England SONIA OIS with `QUANTRA_BOE_DATA=1`)
has a complete set of values, so a day one market is closed (a UK business
day that is a US holiday) is never chosen. The end-of-day snapshot and the
portal's default As-Of use the same date
(`GET /v1/market-data/default-as-of`: the date the examples are at, else
that market-data date). When no curve family has data (the feeds did not
load) nothing rolls and the examples keep their seeded date. Users add their own series and values through the
import and series routes; they live in the same catalogue, tagged with their
source.

## Versions and the engine

The orchestrator's engine bindings are generated from one engine release
(`backend/packages/common/src/quantra_common/engine_client/_generated/`).
FlatBuffers tables evolve by position, so a platform release must run with
the engine it was generated against; see [compatibility.md](compatibility.md).
