"""Set the database role passwords from the environment (idempotent).

The roles are created by the migrations with development passwords equal
to their names. Run this right after ``alembic upgrade head`` (the compose
``migrate`` service does) to apply the passwords of your deployment:

==============================  ==================
Variable                        Role
==============================  ==================
POSTGRES_APP_RW_PASSWORD        app_rw
POSTGRES_APP_RO_PASSWORD        app_ro
POSTGRES_MD_RW_PASSWORD         md_rw
POSTGRES_MD_RO_PASSWORD         md_ro
POSTGRES_NOTES_PASSWORD         notes_rw (optional role, only if it exists)
POSTGRES_OPTION_QUOTES_PASSWORD option_quotes_ro (optional role, only if it exists)
==============================  ==================

An unset or empty variable leaves that role's password unchanged. The
connection uses ``POSTGRES_DSN_ADMIN`` (a superuser or a role with
CREATEROLE). Passwords are never printed. Running it again with the same
values changes nothing visible; rotating a password is running it with a
new value (then restart the services that connect as that role with
their DSNs updated).

Usage::

    POSTGRES_DSN_ADMIN=postgresql://postgres:postgres@localhost:5432/quantra \\
    POSTGRES_APP_RW_PASSWORD=... python scripts/set_role_passwords.py
"""

from __future__ import annotations

import asyncio
import os
import sys
from collections.abc import Mapping
from typing import Final

from sqlalchemy.ext.asyncio import AsyncConnection, create_async_engine

ROLE_PASSWORD_VARIABLES: Final[tuple[tuple[str, str], ...]] = (
    ("app_rw", "POSTGRES_APP_RW_PASSWORD"),
    ("app_ro", "POSTGRES_APP_RO_PASSWORD"),
    ("md_rw", "POSTGRES_MD_RW_PASSWORD"),
    ("md_ro", "POSTGRES_MD_RO_PASSWORD"),
    ("notes_rw", "POSTGRES_NOTES_PASSWORD"),
    ("option_quotes_ro", "POSTGRES_OPTION_QUOTES_PASSWORD"),
)


def quote_literal(value: str) -> str:
    """SQL string literal (standard_conforming_strings, the Postgres default)."""

    return "'" + value.replace("'", "''") + "'"


def alter_statement(role: str, password: str) -> str:
    return f"ALTER ROLE {role} PASSWORD {quote_literal(password)}"


def requested(env: Mapping[str, str]) -> list[tuple[str, str]]:
    """``(role, password)`` for every variable that is set and non-empty."""

    return [(role, env[var]) for role, var in ROLE_PASSWORD_VARIABLES if env.get(var)]


def async_url(dsn: str) -> str:
    for prefix in ("postgresql://", "postgres://", "postgresql+psycopg://"):
        if dsn.startswith(prefix):
            return "postgresql+asyncpg://" + dsn[len(prefix) :]
    return dsn


async def _apply(conn: AsyncConnection, changes: list[tuple[str, str]]) -> list[str]:
    lines: list[str] = []
    for role, password in changes:
        exists = (
            await conn.exec_driver_sql(f"SELECT 1 FROM pg_roles WHERE rolname = '{role}'")  # noqa: S608
        ).first()
        if not exists:
            lines.append(f"{role}: role does not exist, skipped")
            continue
        # Driver-level statement: the password text is never parsed for
        # bind parameters.
        await conn.exec_driver_sql(alter_statement(role, password))
        lines.append(f"{role}: password set")
    return lines


async def main(env: Mapping[str, str] | None = None) -> int:
    env = os.environ if env is None else env
    changes = requested(env)
    if not changes:
        print("set_role_passwords: no password variable set, nothing to do")
        return 0
    dsn = env.get("POSTGRES_DSN_ADMIN", "")
    if not dsn:
        print("set_role_passwords: POSTGRES_DSN_ADMIN is required", file=sys.stderr)
        return 2
    engine = create_async_engine(async_url(dsn))
    try:
        async with engine.begin() as conn:
            lines = await _apply(conn, changes)
    finally:
        await engine.dispose()
    for line in lines:
        print(f"set_role_passwords: {line}")
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
