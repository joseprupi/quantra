# quantra-md-ingester

Command-line jobs that write market data into the `md.*` schema
(`md.canonical_ids`, `md.vendor_mappings`, `md.quote_points`,
`md.snapshots`, `md.snapshot_quotes`, `md.ingestion_log`). The jobs run once
and exit; a cron sidecar in the compose files schedules them. Reads belong to
`services/market_data`. Each feed's terms of use:
[docs/market-data-sources.md](../../../docs/market-data-sources.md).

## Sources

| Source | Feed | Key needed | What it ingests |
|---|---|---|---|
| `boe_ois` | Bank of England OIS spot curve | no | Real GBP SONIA OIS par rates, `GBP.RATES.BOE.OIS.{6M..25Y}.PAR` (10 tenors; zero → discount factor → par conversion) |
| `boe` | Bank of England | no | SONIA fixing + gilt government curve (6 tenors) |
| `treasury` | US Treasury | no | Nominal par curve (10 tenors), real curve (5), bill rates (4): `USD.RATES.UST.OFFICIAL.*` |
| `ecb` | ECB data portal | no | EUR FX reference rates (4) + HICP inflation series (2) |
| `fred` | FRED (St. Louis Fed) | **`FRED_API_KEY`** (free) | US Treasury yields, SOFR, EFFR, SONIA and €STR as republished by FRED, CPI and PCE, breakevens |
| `index_closes` | public index-close files (exchange CSVs, FRED graph CSV) | no | Equity index closes, **opt-in only** (see below) |
| `synthetic` | generated | no | Deterministic demo data for a fixed set of canonical ids (23 series), **opt-in only** |

Without `--source` the default set is `fred,ecb,boe,treasury`; `boe_ois`,
`index_closes` and `synthetic` must be named explicitly. The Bank of England
sources (`boe`, `boe_ois`, `boe_sonia`) run only with `QUANTRA_BOE_DATA=1`;
otherwise each is reported `skipped` (exit status 0). Without
`FRED_API_KEY` the FRED source logs one line and is skipped.

### Opt-in series

Series whose owners restrict reproduction (equity index closes, ICE credit
spreads, volatility indices) are not in the default configuration, and no
compose job loads them. If your use is covered by their terms, load them
explicitly:

- equity index closes: `ingest --source index_closes` (config
  `configs/index_closes/us_indices.json`);
- the restricted FRED series (`configs/fred/restricted.json`): add
  `--include-restricted` to a FRED run, or set
  `MD_INCLUDE_RESTRICTED_SERIES=true` in the job's environment.

## CLI

```bash
uv run quantra-md-ingester <subcommand> [flags]
```

| Subcommand | Purpose |
|---|---|
| `ingest` | Fetch and upsert quotes for a window ending at `--as-of` (default today, UTC). No snapshot. |
| `backfill` | Like `ingest` with a required `--start-date` (an explicit historical pull). |
| `build-snapshot` | Rebuild the named snapshot (default `PUBLIC_USD_EOD`) from data already in `quote_points`. |
| `roll-curve-dates` | Move the reference date of the data-backed curves (and of the `Example · ...` entities) in `app.*` to the latest ingested business day. Idempotent; run after the ingests. |
| `option-eod` | Load an option end-of-day quote file into the optional table `md.option_eod_quotes` (no catalogue entry). |

Window flags: `--as-of` (end date), `--start-date` (explicit start),
`--lookback-days N` (start N days before `--as-of`; the compose jobs use 10,
which also re-reads late publications and revisions). `--best-effort` makes a
run exit 0 with one line when a feed cannot be reached (the boot jobs use it;
the daily jobs do not, so a failing feed shows up).

Every subcommand prints a JSON summary; `build-snapshot` includes
`version_etag_before` / `version_etag_after` so the snapshot etag
trigger's behavior is visible without a `psql` session.

## Quickstart

```bash
# from backend/: Postgres and the schemas
docker compose up -d postgres
export POSTGRES_DSN_ADMIN=postgresql+asyncpg://quantra:quantra@localhost:5432/quantra
uv run alembic -n app upgrade head && uv run alembic -n md upgrade head

export POSTGRES_DSN_MD_RW=postgresql+asyncpg://md_rw:md_rw@localhost:5432/quantra
# keyless feeds, last ten days
uv run quantra-md-ingester ingest --source boe_ois,boe,treasury,ecb --lookback-days 10
# FRED, with a free key from https://fredaccount.stlouisfed.org/apikeys
FRED_API_KEY=... uv run quantra-md-ingester ingest --source fred --lookback-days 10
uv run quantra-md-ingester build-snapshot
```

### Synthetic demo data

`--source synthetic` generates economically-plausible, deterministic
demo market data for a fixed set of canonical ids, useful for tests and
offline experiments:

```bash
uv run quantra-md-ingester ingest --source synthetic
uv run quantra-md-ingester build-snapshot
```

- **Not real data.** Every row carries `source="synthetic"`,
  `meta.synthetic = true`, and a human-readable disclaimer; the tag
  also flows into `md.snapshot_quotes.source`, so provenance is always
  visible.
- **Economic model.** Rate curves (`USD.IRS`, `USD.SOFR`, `EUR.IRS`)
  are upward-sloping, strictly monotone
  (`base + slope·(1 − e^{−t/decay})`) and span to 30Y so the engine
  bootstraps past the longest product maturity. A per-curve, per-day
  parallel shift (seeded by `as_of`) keeps values positive and monotone
  while drifting day to day. Swaption vol ≈ 22% Black, HICP inflation
  ≈ 2.1%, dividend yield ≈ 1.2%.
- **Deterministic.** The same `as_of` reproduces the same values. See
  `connectors/synthetic.py` and `configs/synthetic/standing_demo.json`.
- The short portal ids it writes (`USD.IRS.5Y`,
  `USD.SWPTN.ATM.5Y10Y.VOL`, …) are accepted by the
  write path via the short-id grammar in `canonical.py`.

## Units: honest per series

- Rate connectors normalize vendor **percent to decimals**
  (`units='decimal_rate'`; the raw percent is kept in `raw_value` /
  `meta.raw_value_percent`).
- Series flagged `vendor_unit: "level"` (CPI/PCE indices, VIX, MOVE,
  SOFR index) are stored verbatim with `units='level'`.
- ECB FX reference rates are stored verbatim with `units='spot_rate'`.
- `md.canonical_ids.units` is set on first sight of a series and never
  clobbered afterwards.

## Architecture: connectors + configs

Each source is a connector module in `connectors/` (fetch + parse)
driven by declarative JSON configs in `configs/<source>/` that map
vendor series to canonical ids (with per-series unit flags). The
pipeline (`pipeline.py`) fans out over the requested sources and
upserts through the shared `writer.py`. Connectors log-and-skip
per-series failures; a hard per-source failure (e.g. a missing
`FRED_API_KEY`) fails the invocation with a structured error before
any write transaction opens: which is why the schedulers run each
source as its own job.

To add a connector: write `connectors/<source>.py` returning
`QuoteRecord`s, add a `configs/<source>/*.json` mapping, register the
source in `pipeline.py` (`ALL_SOURCES` / the dispatch block), and
decide whether it belongs in `DEFAULT_SOURCES`. A vendor mapping ships
as config only when it is a real, verified series: placeholder
mappings that "roughly match" have historically written junk fixings
and are deliberately not accepted.

Two write-path rules enforced by the shared writer:

- **Imports only add values to existing series.** The user-facing
  import route (orchestrator `POST /v1/market-data/import`, which
  reuses this service's writer) rejects values for canonical ids that
  don't exist yet: series are created explicitly, never as bare
  auto-created rows.
- **Nightly ingests never clobber user metadata.** The canonical-ids
  upsert only fills `description` when it is empty, so a user's series
  description edit survives the next scheduled tick.

## Connection routing

The worker builds its engine via
`quantra_common.db.make_md_engine(role="rw")`, so the `md_rw` pool
isolation applies. DSN comes from `POSTGRES_DSN_MD_RW`;
`roll-curve-dates` additionally needs `POSTGRES_DSN_APP_RW` (it updates
`app.curves`). See `backend/.env.example`.

## Scheduled runner

The compose files (`docker-compose.yml` and `deploy/docker-compose.release.yml`
at the repository root) start one-shot boot ingests (`--lookback-days 10
--best-effort`) and an `ofelia` cron sidecar that runs the ingester image
once per job, in UTC:

| Job | Time (UTC) | Command |
|---|---|---|
| `md-ingest-boe-ois` | 12:30 | `ingest --source boe_ois --lookback-days 10` (skipped without `QUANTRA_BOE_DATA=1`) |
| `md-ingest-boe` | 17:00 | `ingest --source boe --lookback-days 10` (skipped without `QUANTRA_BOE_DATA=1`) |
| `md-ingest-ecb` | 17:30 | `ingest --source ecb --lookback-days 10` |
| `md-ingest-treasury` | 21:00 | `ingest --source treasury --lookback-days 10` |
| `md-roll-curve-dates` | 21:30 | `roll-curve-dates` |
| `md-ingest-fred` | 22:00 | `ingest --source fred --lookback-days 10` (skipped without `FRED_API_KEY`) |

## Tests

`uv run pytest services/md_ingester` runs the fast hermetic suite
(specs, parsers, CLI, deterministic pipeline). DB-backed tests are
gated behind the `md_ingester_db` marker:

```bash
export QUANTRA_MD_INGESTER_TEST_DSN=postgresql+asyncpg://md_rw:md_rw@localhost:5432/quantra
export QUANTRA_MD_INGESTER_TEST_ADMIN_DSN=postgresql+asyncpg://quantra:quantra@localhost:5432/quantra
uv run pytest -m md_ingester_db services/md_ingester
```

The DB-backed fixtures truncate only the ingester-owned `md.*` tables
on teardown and never touch `app.*`.

## Operational notes

- On a clean database the *first* ingest can take longer than later
  runs (each connector pulls the archive window its configs declare);
  bound it explicitly with `--start-date`.
- Snapshot rebuilds fire the `md.bump_snapshot_etag` statement-level
  trigger; the CLI summary reports the etag before/after.
- Public feeds publish on business days only: an ingest on a weekend
  or holiday finds (and writes) nothing new, which is normal.
