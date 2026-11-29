"""optional reader tenant: role ``notes_rw`` + schema ``notes`` (reads ``md.*``)

An optional tenant for a separate service that keeps its own data next to
the platform's market data (it runs its own migrations in its own schema).
Created ONLY when ``POSTGRES_NOTES_PASSWORD`` is set when this revision runs;
otherwise this revision does nothing. There is no default password.

When enabled:

* Role ``notes_rw`` (LOGIN, password from ``POSTGRES_NOTES_PASSWORD``),
  pinned to ``search_path = notes`` and capped with a CONNECTION LIMIT.
* Schema ``notes`` OWNED by ``notes_rw``; PUBLIC stripped of all rights on it.
* ``USAGE`` on ``md`` + ``SELECT`` on every current ``md`` table, plus default
  privileges so future ``md.*`` tables are readable as well. Read-only.
* NOTHING on ``app``.

Revision ``md/0013`` removes an unused tenant (empty schema, variable unset)
from databases where an earlier version of this revision created it by
default.

Revision ID: 0010_notes_tenant
Revises: 0009_drop_md_drift_views
Create Date: 2026-10-27
"""

from __future__ import annotations

import os
from collections.abc import Sequence

from alembic import op

revision: str = "0010_notes_tenant"
down_revision: str | None = "0009_drop_md_drift_views"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_ROLE = "notes_rw"
_SCHEMA = "notes"
_PASSWORD_ENV = "POSTGRES_NOTES_PASSWORD"
# 5 (pool) + 5 (overflow) for one worker / API process.
_CONNECTION_LIMIT = 10


def _password() -> str | None:
    value = os.environ.get(_PASSWORD_ENV, "")
    return value or None


def _quote_literal(value: str) -> str:
    return "'" + value.replace("'", "''") + "'"


def upgrade() -> None:
    password = _password()
    if password is None:
        return
    exists = (
        op.get_bind()
        .exec_driver_sql(f"SELECT 1 FROM pg_roles WHERE rolname = '{_ROLE}'")  # noqa: S608
        .first()
    )
    verb = "ALTER" if exists else "CREATE"
    # Driver-level statement: no bind-parameter parsing of the password text.
    op.get_bind().exec_driver_sql(
        f"{verb} ROLE {_ROLE} LOGIN PASSWORD {_quote_literal(password)}"
    )
    op.execute(f"ALTER ROLE {_ROLE} CONNECTION LIMIT {_CONNECTION_LIMIT}")

    op.execute(f"CREATE SCHEMA IF NOT EXISTS {_SCHEMA} AUTHORIZATION {_ROLE}")
    op.execute(f"ALTER SCHEMA {_SCHEMA} OWNER TO {_ROLE}")
    op.execute(f"REVOKE ALL ON SCHEMA {_SCHEMA} FROM PUBLIC")

    op.execute(f"GRANT USAGE ON SCHEMA md TO {_ROLE}")
    op.execute(f"GRANT SELECT ON ALL TABLES IN SCHEMA md TO {_ROLE}")
    op.execute(f"ALTER DEFAULT PRIVILEGES IN SCHEMA md GRANT SELECT ON TABLES TO {_ROLE}")

    op.execute(f"ALTER ROLE {_ROLE} SET search_path TO {_SCHEMA}")


def downgrade() -> None:
    # Forward-only in practice (see migrations/README.md). Kept symmetric:
    # removes the tenant only if it exists.
    exists = (
        op.get_bind()
        .exec_driver_sql(f"SELECT 1 FROM pg_roles WHERE rolname = '{_ROLE}'")  # noqa: S608
        .first()
    )
    if not exists:
        return
    op.execute(f"ALTER ROLE {_ROLE} RESET search_path")
    op.execute(f"ALTER DEFAULT PRIVILEGES IN SCHEMA md REVOKE SELECT ON TABLES FROM {_ROLE}")
    op.execute(f"REVOKE SELECT ON ALL TABLES IN SCHEMA md FROM {_ROLE}")
    op.execute(f"REVOKE USAGE ON SCHEMA md FROM {_ROLE}")
    op.execute(f"DROP SCHEMA IF EXISTS {_SCHEMA} CASCADE")
    op.execute(f"DROP ROLE IF EXISTS {_ROLE}")
