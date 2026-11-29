# quantra-common

Shared library used by every backend service.

| Module | Responsibility |
|---|---|
| `settings/` | `pydantic-settings` base class read from the environment (and an optional `.env`), with `require_*` accessors for settings a service needs at start. |
| `logging/` | `structlog` configuration (JSON outside development) and an ASGI middleware that carries `X-Request-Id` into every log line. |
| `db/` | Async SQLAlchemy engine factories per database role (`make_app_engine`, `make_md_engine`), session helper, Alembic discovery for the two migration histories. |
| `auth/` | API-key verification and `AuthContext`. Not used in the default single-user mode. |
| `md_client/` | Async `httpx` client for the market-data service, with retries, typed errors and a pluggable quote cache. |
| `engine_client/` | Async gRPC client for the pricing engine (`client.py`, one method per engine call in `rpcs.py`), a stub client used when no engine is configured, and the FlatBuffers bindings generated from the engine release (`_generated/`, BSD-3-Clause, see `THIRD_PARTY_NOTICES.md`). |
| `types/` | Pydantic models and enums for market-data entities shared by the services (`Quote`, `Snapshot`, `ResolvedQuote`, ...). |

The generated bindings are rebuilt from an engine release with the maintainer
script under `backend/tools/`; the platform must then run with that engine
release (see [docs/compatibility.md](../../../docs/compatibility.md)).

## Tests

```bash
uv run pytest packages/common/tests      # from backend/
```
