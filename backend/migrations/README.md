# Migrations

A single Alembic environment manages two schemas inside one Postgres
instance — `app.*` (user data) and `md.*` (market data).

```
migrations/
└── alembic/
    ├── env.py               # one env, dual-schema, async
    ├── script.py.mako       # revision template
    └── versions/
        ├── app/             # app.* schema (version table alembic_version_app)
        │   ├── 0001_init.py … 0012_drop_quotes_saved.py   # core entities, products, history, traces
        │   ├── 0013_entity_versions.py                    # append-only audit trail
        │   ├── 0014_pricing_hist_trade_version.py
        │   ├── 0015_fx_spots_and_fx_forwards.py
        │   ├── 0016_vol_surface_equity_kinds.py
        │   ├── 0017_option_sheets.py
        │   ├── 0018_option_sheet_curve_refs.py
        │   ├── 0019_pricing_history_append_only.py         # app_rw: SELECT + INSERT only
        │   ├── 0020_managed_entities.py                   # rows the date roll may rewrite
        │   ├── 0021_… 0023_…                              # commodities
        │   └── 0024_portfolio_books_snapshots.py          # books, positions, market snapshots
        └── md/              # md.* schema (version table alembic_version_md)
            ├── 0001_init.py … 0006_role_connection_limits.py
            ├── 0007_… 0009_…                              # compatibility views, added then dropped
            ├── 0010_notes_tenant.py                       # optional reader tenant (password variable)
            ├── 0011_option_eod_quotes.py                  # optional option end-of-day table
            ├── 0012_option_quotes_reader.py               # optional reader role (password variable)
            ├── 0013_optional_roles_cleanup.py             # removes unused optional roles
            └── 0014_series_lifecycle.py                   # series soft delete + append-only history
```

Database check scripts (round trips, pool saturation) are maintainer tools
under `../tools/db/`. Role passwords are applied after the migrations by
`../scripts/set_role_passwords.py` (below).

## How the dual-schema env works

`alembic.ini` (at the repo root) declares two named sections, `[app]`
and `[md]`. Each fixes the section's `version_locations` (one of the
two `versions/<schema>/` directories) and `version_table`
(`alembic_version_app` / `alembic_version_md`). Both version tables
live in the `public` schema so neither runtime role needs to see them.

The schema is selected per invocation:

```bash
uv run alembic -n app upgrade head
uv run alembic -n md  upgrade head
```

`env.py`:

- Reads `config.config_ini_section` to learn which schema this run
  targets, and refuses to proceed on the default `[alembic]` section
  (so a forgotten `-n` flag never silently writes to the wrong
  version table).
- Pulls the connection URL from `Settings.require_postgres_dsn_admin()`
  — the admin DSN, since migrations need superuser/owner privileges
  (`CREATE ROLE`, `CREATE EXTENSION`, `CREATE SCHEMA`, `ALTER ROLE
  ... SET search_path`).
- Runs migrations through SQLAlchemy's async engine
  (`async_engine_from_config` + `connection.run_sync`), so the only
  Postgres driver the workspace ships is asyncpg.

## Naming convention

Per-schema sequential, zero-padded: `0001_init.py`, `0002_<slug>.py`,
…. The two schemas keep independent counters because they are two
independent DAGs. Timestamped revision IDs were considered and
rejected — sequential numbers read more cleanly when the two
sequences interleave in PR diffs.

When generating a new revision, scope it explicitly to one schema:

```bash
uv run alembic -n app revision -m "add users table"
# writes migrations/alembic/versions/app/000N_add_users_table.py
```

## Authoring rules

1. **Use schema-qualified DDL.** Migrations run as the admin role,
   whose default `search_path` is `public`. Always write
   `CREATE TABLE app.foo (…)`, never `SET search_path = app; CREATE
   TABLE foo (…)`.
2. **Roles are guarded, tables are not.** Check `pg_roles` before
   `CREATE ROLE` (roles are cluster-wide and may already exist). Tables and
   indexes are created plainly: each revision runs once per database.
   Passwords are sent with `exec_driver_sql` and a quoted literal, never
   inside a `DO $$ … $$` block or a bound `text()` statement.
3. **Forward only.** Downgrades exist for development but several are
   destructive (they drop schemas or the audit trail). Production
   rollback = restore the backup taken before the upgrade
   (`../deploy/UPGRADE.md`). Never rewrite an applied revision's effect;
   repair with a new revision (for example `md/0013`).
4. **Schema-qualified extension calls.** Roles' `search_path` is
   pinned to their own schema (no `public`). Call extension
   functions as `public.gen_random_uuid()`, `public.digest(...)`,
   etc. — never bare.
5. **Same admin role across runs.** `ALTER DEFAULT PRIVILEGES` only
   takes effect for objects created by the role that ran the alter.
   All migrations must run under the same `POSTGRES_DSN_ADMIN` role
   (the dev container's superuser is `quantra`).
6. **Don't grant `CREATE` on the schema to runtime roles.** Tables
   are created by the migration; runtime roles only need DML.

## Connection / role cheat sheet

| Role     | Schema | Privileges               | Search path | DSN env var               | Password variable |
|----------|--------|--------------------------|-------------|---------------------------|-------------------|
| `app_rw` | `app`  | SELECT/INSERT/UPDATE/DELETE (SELECT/INSERT only on `entity_versions`, `pricing_history`) | `app` | `POSTGRES_DSN_APP_RW` | `POSTGRES_APP_RW_PASSWORD` |
| `app_ro` | `app`  | SELECT                   | `app`       | `POSTGRES_DSN_APP_RO`     | `POSTGRES_APP_RO_PASSWORD` |
| `md_rw`  | `md`   | SELECT/INSERT/UPDATE/DELETE | `md`     | `POSTGRES_DSN_MD_RW`      | `POSTGRES_MD_RW_PASSWORD` |
| `md_ro`  | `md`   | SELECT                   | `md`        | `POSTGRES_DSN_MD_RO`      | `POSTGRES_MD_RO_PASSWORD` |
| `notes_rw` (optional) | own schema `notes` | SELECT on `md` | `notes` | external service | `POSTGRES_NOTES_PASSWORD` |
| `option_quotes_ro` (optional) | `md` | SELECT on `md.option_eod_quotes` only | (default) | `POSTGRES_DSN_OPTION_QUOTES` | `POSTGRES_OPTION_QUOTES_PASSWORD` |
| admin (superuser) | n/a | migrations only | (default) | `POSTGRES_DSN_ADMIN` | (database container) |

The four runtime roles are created by `app/0001` and `md/0001` with
development passwords equal to their names. `scripts/set_role_passwords.py`
sets them from the password variables (unset = unchanged; idempotent;
passwords never printed); the compose `migrate` service runs it after the
migrations. The two optional roles exist only when their password variable
is set at migration time; there is no default password.

## `app.*` entity tables

The tables provisioned by `0002`–`0020` cover every entity the portal
persists (plus the pricing history / trace logs). Each "named entity" row
follows the same template — `id UUID PK`, `owner_uid` (FK to
`app.users(uid) ON DELETE RESTRICT`), `name`, JSONB body, `created_at`,
`updated_at` (maintained by the shared `app.set_updated_at()` trigger),
`deleted_at` (soft delete), `(owner_uid)` index, and a partial unique
index on `(owner_uid, name) WHERE deleted_at IS NULL`. Cross-entity
references inside JSONB bodies are **soft references**: the linked row
may legitimately be deleted or replaced by an inline definition.

| Table | Purpose |
|---|---|
| `users` | One row per user (the single user, or an API-key owner). `uid` is the natural PK; every other table FKs here. |
| `api_keys` | Programmatic credentials for non-portal clients. `key_hash` is the SHA-256 of the raw key. |
| `indices` | Saved IBOR / Overnight / Inflation index definitions. |
| `curves` | Saved discount / forward / inflation curves. `points` JSONB stays separate from the rest of the body. |
| `curve_sets` | Named bundles of curve / credit-curve / quote IDs (soft refs). |
| `credit_curves` | Saved credit curves (flat / manual / quote-book-backed). |
| `snapshots` | A named, dated bundle of quote references. |
| `quote_book` | Unused since market data moved to `md.*` (no reader or writer). |
| `vol_surfaces` | Saved swaption / equity / optionlet vol surface specs (`kind` discriminator). |
| `swaption_models` | Calibrated short-rate models (Hull-White today). |
| `swaps_ir` | Saved interest-rate swaps (full request JSONB). |
| `swaps_inflation` | Saved inflation swaps. |
| `swaptions` | Saved swaptions. |
| `bonds_fixed` | Saved fixed-rate bonds. |
| `bonds_floating` | Saved floating-rate bonds. |
| `cds` | Saved credit default swaps. |
| `equity_options` | Saved equity options. |
| `fx_spots` | Saved FX spot rates (inline or market-data referenced). |
| `fx_forwards` | Saved FX forwards. |
| `option_sheets` | Saved option quote sheets (with discount / dividend curve references). |
| `pricing_history` | Append-only log of every pricing call (no UPDATE/DELETE for `app_rw`). |
| `pricing_traces` | Per-request pricing pipeline traces (the portal's Investigate page). |
| `entity_versions` | Append-only version history of every named entity (create / amend / delete / restore, actor, reason, full snapshot). |
| `managed_entities` | Entities the `roll-curve-dates` job keeps on the latest market-data date (written only by that job). |

Rows the date roll rewrites get a version row with actor
`system:roll-curve-dates`. Version snapshots written at the audit trail's
introduction (`app/0013` backfill) include `owner_uid`; runtime snapshots
do not.

### Verifying the schema end-to-end

`../tools/db/roundtrip_app_schema.py` is an ad-hoc verification script: it
inserts a representative row into every entity table via `app_rw`,
reads it back via `app_ro`, asserts byte-for-byte equality on first-class
and JSONB columns, and confirms that `app_ro` is denied INSERT / UPDATE /
DELETE. Run it after a fresh `alembic -n app upgrade head`:

```bash
uv run python tools/db/roundtrip_app_schema.py
```

It is deliberately **not** part of `pytest`; CI doesn't talk to a live
Postgres yet (`docker compose` is only available in the dev workflow).

## Per-role `CONNECTION LIMIT`

Each schema's role pair gets a Postgres-side cap on simultaneous
connections, set by an additive migration that lives next to the role's
`0001_init.py`:

| Role     | Migration | Default `rolconnlimit` |
|----------|-----------|:----------------------:|
| `app_rw` | `app/0008_role_connection_limits.py`, `app/0026_valuation_runs.py` | 62 |
| `app_ro` | `app/0008_role_connection_limits.py`, `app/0026_valuation_runs.py` | 63 |
| `md_rw`  | `md/0006_role_connection_limits.py`  | 8  |
| `md_ro`  | `md/0006_role_connection_limits.py`  | 25 |

The values are the per-process pool maximum
(`pool_size + max_overflow`) for that role (for `app_rw` / `app_ro`: the
orchestrator's 30 / 15 plus four valuation runners at 8 / 12, the runner
service's `PG_POOL_SIZE_APP_*` + `PG_POOL_MAX_OVERFLOW_APP_*`; the compose
files set Postgres' `max_connections` to 200); both must move together
when the matching `Settings` defaults change, keeping the
`Σ rolconnlimit + admin_headroom ≤ max_connections` invariant (see the
pool-sizing notes in the backend [`README.md`][repo-readme] and
`packages/common/src/quantra_common/settings/base.py`). The optional roles
add 10 (`notes_rw`) and 5 (`option_quotes_ro`) when enabled: raise
`max_connections` accordingly if you enable both.

[repo-readme]: ../README.md

The acceptance runbook is `../tools/db/saturate_md_rw.py` — it pins every
`md_rw` slot, confirms one extra checkout raises a client-side
`TimeoutError`, then runs five `app_rw` queries to prove isolation.

```bash
uv run python tools/db/saturate_md_rw.py
```

## Operational notes

- **Backup / restore (dev):**

  ```bash
  # container name for the repo-root compose stack (the backend dev
  # compose uses quantra-dev-postgres instead):
  docker exec quantra-postgres pg_dump -U quantra -d quantra \
    --schema=app --schema=md > quantra-backup.sql
  docker exec -i quantra-postgres psql -U quantra -d quantra \
    < quantra-backup.sql
  ```

  For the safe production-style upgrade/backup flow, see
  [`../deploy/UPGRADE.md`](../deploy/UPGRADE.md).

- **Resetting a dev database from scratch:**

  ```bash
  docker compose down -v   # nukes the postgres_data volume
  docker compose up -d postgres
  uv run alembic -n app upgrade head
  uv run alembic -n md  upgrade head
  ```
