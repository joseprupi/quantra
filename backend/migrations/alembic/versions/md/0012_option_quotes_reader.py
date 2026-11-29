"""option quotes reader: role ``option_quotes_ro`` (SELECT md.option_eod_quotes only)

The orchestrator's equity-volatility chain (option quotes → implied
forwards → volatility surface) can read the optional
``md.option_eod_quotes`` table (md/0011) through exactly one role, created
ONLY when ``POSTGRES_OPTION_QUOTES_PASSWORD`` is set when this revision runs
(no default password; otherwise this revision does nothing):

* Role ``option_quotes_ro`` (LOGIN, password from the variable),
  CONNECTION LIMIT 5.
* ``USAGE`` on ``md`` + ``SELECT`` on ``md.option_eod_quotes`` ONLY: no
  other ``md`` table, nothing on ``app``, no default privileges.
* ``md_ro`` (the read service and the catalog) still gets nothing.

The orchestrator connects as this role only when
``POSTGRES_DSN_OPTION_QUOTES`` is set; without it the ``/v1/option-quotes``
table routes answer 503. Revision ``md/0013`` removes the role from
databases where an earlier version of this revision created it with a
default password and the table is empty.

Revision ID: 0012_option_quotes_reader
Revises: 0011_option_eod_quotes
Create Date: 2026-11-07
"""

from __future__ import annotations

import os
from collections.abc import Sequence

from alembic import op

revision: str = "0012_option_quotes_reader"
down_revision: str | None = "0011_option_eod_quotes"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_ROLE = "option_quotes_ro"
_TABLE = "md.option_eod_quotes"
_PASSWORD_ENV = "POSTGRES_OPTION_QUOTES_PASSWORD"
_CONNECTION_LIMIT = 5


def _quote_literal(value: str) -> str:
    return "'" + value.replace("'", "''") + "'"


def upgrade() -> None:
    password = os.environ.get(_PASSWORD_ENV, "")
    if not password:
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
    op.execute(f"GRANT USAGE ON SCHEMA md TO {_ROLE}")
    op.execute(f"GRANT SELECT ON {_TABLE} TO {_ROLE}")


def downgrade() -> None:
    exists = (
        op.get_bind()
        .exec_driver_sql(f"SELECT 1 FROM pg_roles WHERE rolname = '{_ROLE}'")  # noqa: S608
        .first()
    )
    if not exists:
        return
    op.execute(f"REVOKE ALL ON {_TABLE} FROM {_ROLE}")
    op.execute(f"REVOKE USAGE ON SCHEMA md FROM {_ROLE}")
    op.execute(f"DROP ROLE IF EXISTS {_ROLE}")
