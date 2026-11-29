# Development

The repository has two independent subtrees, each with its own toolchain:

| | Toolchain | Gate (what CI runs) |
|---|---|---|
| `backend/` | Python 3.12, [uv](https://docs.astral.sh/uv/) 0.11 | `uv sync --all-packages --group dev`, `uv run ruff check .`, `uv run ruff format --check .`, `uv run mypy packages services`, `uv run pytest` |
| `frontend/` | Node 20, npm | `npm ci`, `npm run lint`, `npx tsc --noEmit`, `npx vitest run`, `npm run build` |

Use `npm ci` (not `npm install`) so the lockfile is not rewritten. CI
(`.github/workflows/ci.yml`) also validates the compose files, checks that the
release compose mirrors the root one, runs shellcheck and the version guard.

## The default test suites are hermetic

`uv run pytest` and `npx vitest run` need no database, engine or network:
the backend tests use an in-process stub engine and fake stores. Tests that
need real services are skipped unless you opt in with environment variables
(below).

Do not keep a `backend/.env` that points at real services while you run the
backend tests: the settings read that file, and tests that expect the stub
engine would reach your database and engine instead. Keep the variables for
running services in a separate file and export them only in the shell that
runs a service, for example:

```bash
cd backend
cp .env.example dev.env            # edit as needed; *.env files are ignored by git
set -a; . ./dev.env; set +a        # in the shell that runs the API, not the tests
```

## Running services from a checkout

```bash
# Postgres and the engine, from backend/
docker compose up -d postgres
docker compose --profile live-engine up -d quantra-engine

# schemas and roles
uv run alembic -n app upgrade head && uv run alembic -n md upgrade head

# the API (port 8080; AUTH_MODE=single_user and TRUSTED_ORIGINS=http://localhost:5173 in dev.env)
# and the market-data service (port 8082), each in its own shell
uv run --package quantra-orchestrator python -m quantra_orchestrator
uv run --package quantra-market-data python -m quantra_market_data

# the portal dev server (port 5173); it calls the API on localhost:8080 and
# market_data on localhost:8082 (frontend/.env.example lists the overrides)
cd ../frontend && npm ci && npm run dev
```

Alternatively run the whole stack with the root compose file and publish the
internal services with the development override:

```bash
docker compose -f docker-compose.yml -f docker-compose.dev.yml up -d
```

## Tests against live services

These suites run when their variables are set; start the root stack with
`docker-compose.dev.yml` so Postgres (5432), the engine (50051) and market_data
(8082) are reachable on 127.0.0.1. Use the passwords from your `.env`.

| Variables | What runs |
|---|---|
| `QUANTRA_ORCHESTRATOR_TEST_ENGINE_GRPC_TARGET=localhost:50051` | Engine integration tests: every product priced by the real engine. |
| plus `QUANTRA_ORCHESTRATOR_TEST_MD_BASE_URL=http://localhost:8082` and `QUANTRA_ORCHESTRATOR_MD_SMOKE_DSN=postgresql+asyncpg://md_rw:<pw>@localhost:5432/quantra` | Per-product smokes with market data resolved from the database. |
| `QUANTRA_ORCHESTRATOR_TEST_APP_RW_DSN`, `QUANTRA_ORCHESTRATOR_TEST_APP_RO_DSN`, `QUANTRA_ORCHESTRATOR_TEST_ADMIN_DSN` | Data-layer tests on a real database (roles, grants, version history). |
| `QUANTRA_MD_INGESTER_TEST_DSN`, `QUANTRA_MD_INGESTER_TEST_ADMIN_DSN` | Ingester writes and the roll job. |
| `QUANTRA_MD_TEST_DSN`, `QUANTRA_MD_TEST_ADMIN_DSN` | market_data service queries and migrations. |

Run them against a disposable database: some tests create and drop rows.

## End-to-end journeys

`frontend/e2e/full/` drives the portal of a running stack with Playwright and
cross-checks prices against the API:

```bash
docker compose up -d                 # from the repository root
cd frontend
npx playwright install chromium      # once
npm run test:e2e                     # E2E_PORTAL_URL defaults to http://localhost:5173
```

The seeded-example journeys need `QUANTRA_SEED_EXAMPLES=1` (the default). The
nightly workflow runs the same suite on a fresh stack.

## Generated code

- Engine bindings (`backend/packages/common/src/quantra_common/engine_client/_generated/`)
  are generated from an engine release; regenerate them with the script under
  `backend/tools/` when the engine pin changes, and update
  [compatibility.md](compatibility.md).
- Portal API types (`frontend/src/lib/api/_generated/orchestrator.d.ts`) come
  from the API's OpenAPI document: `ORCH_URL=http://localhost:8080 frontend/scripts/regen_orchestrator_types.sh`.

## Commits and pull requests

See [CONTRIBUTING.md](../CONTRIBUTING.md). For changes that affect prices,
also price on a live stack: the hermetic tests cannot detect a wrong request
reaching the engine.
