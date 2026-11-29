# Configuration

## Compose variables

Set them in `.env` next to the compose file (`.env.example` lists them with
their defaults). They apply to both `docker-compose.yml` and
`deploy/docker-compose.release.yml`.

| Variable | Default | Meaning |
|---|---|---|
| `BIND_ADDR` | `127.0.0.1` | Address every published port binds to. See [SECURITY.md](../SECURITY.md) before changing it. |
| `PORTAL_HOST_PORT` | `5173` | Portal. |
| `ORCHESTRATOR_HOST_PORT` | `8080` | API. |
| `POSTGRES_HOST_PORT`, `QUANTRA_ENGINE_HOST_PORT`, `MD_SERVICE_HOST_PORT` | `5432`, `50051`, `8082` | Published only with `docker-compose.dev.yml`. |
| `POSTGRES_PASSWORD` | `quantra` | Superuser `quantra`. Applied when the volume is first created. |
| `POSTGRES_APP_RW_PASSWORD`, `POSTGRES_APP_RO_PASSWORD`, `POSTGRES_MD_RW_PASSWORD`, `POSTGRES_MD_RO_PASSWORD` | role name | Service roles; re-applied by `migrate` on every start. |
| `POSTGRES_NOTES_PASSWORD` | empty | Creates the optional role `notes_rw` (read on `md.*`, owns schema `notes`) for an external service. Empty: no role. |
| `POSTGRES_OPTION_QUOTES_PASSWORD` | empty | Creates the optional role `option_quotes_ro`, reader of a bring-your-own option-quote table `md.option_eod_quotes`. Empty: no role. |
| `POSTGRES_DSN_OPTION_QUOTES` | empty | DSN the API uses for that table. Empty: `/v1/option-quotes/underlyings` answers 200 with `available: false` and `/sheet` answers 503; option sheets work. |
| `ALLOWED_HOSTS` | empty | Comma-separated host names the API may be addressed by besides `localhost`, single-label names and IP addresses. **Set it when users reach the stack through a DNS name** (e.g. `quantra.example.com`); requests for any other dotted name get 403 `host_not_allowed`. `*` disables the check. |
| `TRUSTED_ORIGINS` | empty | Extra browser origins allowed to send state-changing requests (a portal dev server on another port). Writes from any other origin get 403 `cross_origin_refused`. |
| `MAX_REQUEST_BODY_BYTES` | `33554432` | Largest request body (413 `payload_too_large`). |
| `MD_MAX_QUOTE_AGE_DAYS` | `10` | A quote whose latest value is older than this many days before the pricing date counts as missing (the error names its latest date). |
| `TRACE_RETENTION_DAYS` | `30` | The daily `prune` job (03:00 UTC) deletes pricing traces older than this. |
| `DELETED_RETENTION_DAYS` | empty | When set, `prune` also removes soft-deleted entities deleted longer ago (their version history is kept). |
| `PRICING_HISTORY_RETENTION_DAYS` | empty | When set, `prune` also removes pricing-history rows older than this (runs as the superuser, the application role cannot delete history). |
| `FRED_API_KEY` | empty | Enables the FRED feed. |
| `QUANTRA_BOE_DATA` | `0` | `1` loads the Bank of England feeds (SONIA fixing, gilt curve, SONIA OIS curve) at boot and daily and seeds the GBP SONIA OIS curve. Off by default: the data is published under the Bank's website terms ([market-data-sources.md](market-data-sources.md#bank-of-england-data-opt-in)). |
| `FIXINGS_BACKFILL_DAYS` | `730` | Days of the index-fixings series (BoE SONIA with `QUANTRA_BOE_DATA=1`, FRED SOFR and ESTR, synthetic Euribor 6M) the `fixings-backfill` one-shot loads on start. |
| `FIXINGS_LOOKBACK_DAYS` | `730` | Days before the pricing date an index that reads its fixings from a series reads (and a market snapshot freezes). See [market-data.md](market-data.md#index-fixings). |
| `QUANTRA_SEED_EXAMPLES` | `1` | Seed the `Example · ...` entities and trades. |
| `QUANTRA_SEED_DEMO_BOOKS` | empty | `small` or `large`: seed example books at scale (1,000 / 28,500 trades, needs the examples; see [portfolio.md](portfolio.md#example-books)). |
| `DEFAULT_AS_OF` | `2025-01-15` | Portal's initial As-Of before any data has been ingested. |
| `QUANTRA_ENGINE_IMAGE` | the paired release | Engine image; see [compatibility.md](compatibility.md). |
| `QUANTRA_ENGINE_COMMAND` | empty | Override the engine entrypoint (only for a locally built engine). |
| `PRICING_MAX_CONCURRENCY` | `8` | Engine requests one pricing call or one valuation-run task keeps in flight (8 = one engine container's workers). |
| `PRICING_MAX_CONCURRENCY_CEILING` | `64` | Upper bound of a valuation run's adaptive concurrency (the runner starts at `PRICING_MAX_CONCURRENCY` or the run's `max_concurrency` and adjusts it from the engine's latency; see docs/portfolio.md, "Adaptive concurrency"). |
| `RUNNER_ENGINE_TIMEOUT_S` | `330` | The valuation runner's engine deadline (seconds); keep it above the engine's route timeout (`QUANTRA_ROUTE_TIMEOUT_MS`, 300 s): a worker keeps computing a request after its caller gave up. |
| `ENGINE_HTTP_URL` | `http://quantra-engine:8080` | The engine's HTTP gateway, for its `/meta` `capacity` (engine >= 0.17.1): a run's initial requests in flight = the engine's workers, and its `schema_hash` (engine >= 0.17.4): stored trade blocks are used only when it equals the platform's (runner and API; the API reports it in the block status). Without it the run starts at `max_concurrency` and `RUN_TRADE_BLOCKS=store` behaves as `off`. |
| `RUNNER_STALE_AFTER_S` | `300` | The valuation runner re-queues a task whose runner stopped heart-beating this long (once; then the run fails). See [portfolio.md](portfolio.md#runs). |
| `RUN_CHUNKING` | `affinity` | How the valuation runner turns a run's market groups into engine requests: `affinity`, `split`, `balanced` or `fixed`. See [portfolio.md](portfolio.md#grouping-and-requests). |
| `RUNNER_TASKS_IN_FLIGHT` | `4` | Tasks of a run one runner prices at once (they share the run's limit on engine requests in flight). |
| `RUN_ENGINE_CLIENT` | empty (`auto`) | How the runner packs and sends its engine requests. `auto`: the engine's batch client with a pool of packing processes for a task of `RUN_BATCH_POOL_MIN_TRADES` trades or more (swaptions excepted) when the runner may use more than 2 CPUs, the runner's own path otherwise. `own`: the runner's own request builder for every task. `batch`: the client for every batch. See [portfolio.md](portfolio.md#the-engines-batch-client). |
| `RUN_TRADE_BLOCKS` | `store` | Runner: `store` assembles engine requests from the trades' stored blocks (`app.trade_blocks`; missing or stale ones built and written back), `off` builds every request per run (no table read or written). `store` needs an engine reporting the same `schema_hash` in `GET /meta` as the platform's engine client (`ENGINE_HTTP_URL` set); otherwise it behaves as `off` with one warning and block status gives the reason (`mode_reason`). Set on the runner and the API (the API reports it in block status); the compose files pass the same value to both. A platform upgrade changes the block key (`schema-<engine schema hash>|platform-<version>|builders-<n>`), so the first run after an upgrade rebuilds and rewrites every block it uses. See [portfolio.md](portfolio.md#stored-trade-blocks). |
| `RUN_PRICE_ONLY` | `auto` | Runner: `auto` sends sensitivity scenario requests with the engine's `price_only` (NPVs only, engine >= 0.17.5); `off` asks for full responses. See [portfolio.md](portfolio.md#sensitivity-runs). |
| `RUN_BLOCKS_SEND` | `own` | Runner, `store` mode: `own` sends each request assembled from blocks on the runner's channel; `batch` hands them to the engine client's `price_batch` as `BlockGroup`s. See [portfolio.md](portfolio.md#stored-trade-blocks). |
| `RUN_VERIFY_REQUESTS` | empty | Runner: `1` checks every request assembled from blocks with the engine client's `verify_request` before sending it (debugging; slow). |
| `RUN_SENSITIVITY_PATCH` | `1` | Runner: `0` builds each sensitivity scenario's market block again instead of patching the base one (a check of the patching; slower). |
| `SENSITIVITY_MAX_SCENARIOS` | `500` | API: most scenarios a sensitivity run may plan; more: 422 `sensitivity_too_many_scenarios`. See [portfolio.md](portfolio.md#sensitivity-runs). |
| `RUN_BATCH_POOL` | empty (on above 2 CPUs) | `0` switches the packing pool off (then `auto` = `own`). |
| `RUN_BATCH_PROCESSES` | empty | Packing processes of the pool. Empty: the CPUs the runner's container may use (cgroup quota and CPU affinity), at most 16; none on 2 CPUs or fewer. Each process holds a copy of the runner (about 110 MB). |
| `RUN_BATCH_POOL_MIN_TRADES` | `1000` | A task with fewer trades stays on the runner's own path (`auto`) or packs in a thread (`batch`). |
| `RUN_BATCH_SERIAL` | `1` | Runner: one batch-client call at a time per runner; `0` lets a runner's tasks call it at once. |
| `RUN_BATCH_START_METHOD` | empty (`forkserver`) | How the pool's processes start: `forkserver`, `spawn` or `fork` (`fork` can hang a runner that holds a live gRPC channel). |
| `ENGINE_TIMEOUT_S` | `180` | API's per-call engine deadline, seconds. |
| `QUANTRA_GATEWAY_DEADLINE_MS`, `QUANTRA_ROUTE_TIMEOUT_MS`, `QUANTRA_REQUEST_BUDGET_MS` | `300000` | Engine-side deadlines, milliseconds. |
| `GA_MEASUREMENT_ID` | empty | Google Analytics 4 id for the portal; empty loads no analytics. |
| `LOG_LEVEL` | `INFO` | Python services. |
| `*_CONTAINER_NAME`, `QUANTRA_NET_NAME` | `quantra-*`, `quantra-net` | Names, to run several stacks side by side. |
| `REGISTRY`, `QUANTRA_VERSION` | `ghcr.io/joseprupi`, required | Release compose only: where the images come from and which version. |

### Passwords

The DSNs are built from the password variables, so a password containing
`@ : / ? #` or `%` must be percent-encoded (for example `p@ss` as `p%40ss`).
The service-role passwords can be changed at any time: edit `.env` and run
`docker compose up -d` (the `migrate` container applies them, then the
services reconnect). The superuser password is only read when Postgres
initialises an empty volume; to change it later:

```bash
docker compose exec postgres psql -U quantra -d quantra -c "ALTER ROLE quantra PASSWORD 'new-password'"
```

then update `POSTGRES_PASSWORD` in `.env`.

## Service settings

The Python services read their settings from environment variables
(pydantic-settings). The compose files set what the stack needs; when you run
a service from a checkout, `backend/.env.example` lists the variables with
development defaults. The main ones:

| Variable | Service | Meaning |
|---|---|---|
| `POSTGRES_DSN_APP_RW`, `POSTGRES_DSN_APP_RO`, `POSTGRES_DSN_MD_RW`, `POSTGRES_DSN_MD_RO` | API, ingester, market_data | Database roles. |
| `POSTGRES_DSN_ADMIN` | migrations | Superuser DSN, used only by Alembic and the role-password step. |
| `ENGINE_GRPC_TARGET` | API | Engine address (`host:port`). Unset: a stub engine that answers `engine_unavailable`. |
| `MD_SERVICE_URL` | API | market_data base URL. |
| `AUTH_MODE` | API | `single_user` (the compose files; no login, one implicit user; refused when `ENV=prod`) or `api_key` (an `X-API-Key` header per request, checked against `app.api_keys`; not a supported multi-user mode yet, see [SECURITY.md](../SECURITY.md)). Unset: taken from `DEV_AUTH_BYPASS`. |
| `DEV_AUTH_BYPASS` | API | Older spelling of `AUTH_MODE=single_user`, read only when `AUTH_MODE` is unset. The portal does not read it (it always runs as the single local user). |
| `HEAVY_ROUTE_CONCURRENCY` | API | Concurrent requests per group of expensive tool routes (default 4; 429 above). |
| `MD_INCLUDE_RESTRICTED_SERIES` | ingester | `true` also loads the restricted FRED series (see [market-data-sources.md](market-data-sources.md)). |
| `MD_INGESTER_CONTACT` | ingester | Contact (URL or e-mail) added to the User-Agent sent to public data hosts. |
| `ENV` | all | `dev` or `prod`. |
| `TRACE_CAPTURE` | API | Record a per-stage trace of each pricing request (default true; `false` stores none). |
| `PG_POOL_*` | all | Connection pool size per role. |

An empty variable counts as unset. The authoritative list is the settings
classes:
`backend/packages/common/src/quantra_common/settings/base.py` and
`backend/services/orchestrator/src/quantra_orchestrator/settings.py`.

## Portal settings

The portal image writes `/config.js` at start from `ORCHESTRATOR_URL`,
`ORCHESTRATOR_PROXY_TARGET`, `MARKET_DATA_URL`, `MD_PROXY_TARGET`,
`DEFAULT_AS_OF` and `GA_MEASUREMENT_ID`; see the comment at
the top of `frontend/docker/entrypoint.sh`.

## Retention job

`python -m quantra_orchestrator prune [--dry-run]` applies the three
retention settings once. The compose files run it every day at 03:00 UTC from
the `ofelia` sidecar (job `prune`). To run it by hand:

```bash
docker compose exec orchestrator python -m quantra_orchestrator prune --dry-run
```

The API container has the application role's DSN; pruning pricing history
also needs `POSTGRES_DSN_ADMIN`, which only the cron job is given.
