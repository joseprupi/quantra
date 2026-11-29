# Quantra backend

The Python half of Quantra: a [uv](https://docs.astral.sh/uv/) workspace with
three services and one shared library. The browser portal is in
[`../frontend`](../frontend); the pricing engine is a separate project
([quantraserver](https://github.com/joseprupi/quantraserver)) used as a Docker
image. How the pieces fit: [docs/architecture.md](../docs/architecture.md).

| Package | What it is |
|---|---|
| [`services/orchestrator`](services/orchestrator/README.md) | The HTTP API (FastAPI): entities with version history, pricing, calibration, market-data import, traces. |
| [`services/market_data`](services/market_data/README.md) | Read-only HTTP service over `md.*`: catalogue, series history, quote resolution. |
| [`services/md_ingester`](services/md_ingester/README.md) | Command-line jobs that load public market data into `md.*` and roll curve dates. |
| [`packages/common`](packages/common/README.md) | Shared settings, logging, database engines, engine gRPC client and generated bindings. |

## Layout

```
backend/
├── pyproject.toml, uv.lock     workspace definition, tool configuration, lockfile
├── alembic.ini, migrations/    database migrations, two histories (app, md)
├── docker-compose.yml          development infrastructure: Postgres, optional engine
├── packages/common/
├── services/{orchestrator,market_data,md_ingester}/
├── scripts/                    scripts shipped in the orchestrator image (seeding, smoke test)
└── tools/                      maintainer tools (binding regeneration, sheet generators)
```

## Development

Python 3.12 and uv 0.11:

```bash
uv sync --all-packages --group dev
uv run ruff check . && uv run ruff format --check .
uv run mypy packages services
uv run pytest                 # hermetic: no database, engine or network needed
```

These four commands are the CI gate. Database-backed and live-engine tests
are skipped unless you opt in; running services from a checkout, the opt-in
test lanes and why a local `.env` must not point the tests at real services
are in [docs/development.md](../docs/development.md).

Migrations:

```bash
docker compose up -d postgres                      # from backend/
POSTGRES_DSN_ADMIN=postgresql+asyncpg://quantra:quantra@localhost:5432/quantra \
  uv run alembic -n app upgrade head
POSTGRES_DSN_ADMIN=postgresql+asyncpg://quantra:quantra@localhost:5432/quantra \
  uv run alembic -n md upgrade head
```

See [`migrations/README.md`](migrations/README.md) for the schemas and roles.

## Images

Each service has a Dockerfile (`services/*/Dockerfile`), built with
`backend/` as the context and the repository root as the `repo` context (for
the licence files):

```bash
docker build --build-context repo=.. -f services/orchestrator/Dockerfile -t quantra-orchestrator:local .
```

The images run as an unprivileged user and are published for every release
(see [deploy/README.md](../deploy/README.md)).

## Licence

BSD 3-Clause, see [`../LICENSE`](../LICENSE) and
[`../THIRD_PARTY_NOTICES.md`](../THIRD_PARTY_NOTICES.md).
