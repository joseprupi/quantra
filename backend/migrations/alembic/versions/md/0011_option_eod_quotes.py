"""option end-of-day quotes: ``md.option_eod_quotes`` (bring your own file)

An optional table for end-of-day option quotes loaded from a file by
``md-ingester option-eod`` (one row per underlying, quote date, root,
expiry, strike and type, with bid/ask at two snapshots, volume and open
interest). It ships empty. Option quote data is usually licensed; whoever
loads it is responsible for respecting that licence, so the table is kept
away from every public surface:

* ``md_ro`` (the market-data read service and the catalog) gets NOTHING;
  the ``md`` default privileges from ``0001_init`` are revoked for this
  table right after it is created.
* ``md_rw`` gets INSERT + DELETE plus column-level SELECT on the six
  primary-key columns only, so the loader can replace a day idempotently
  (DELETE the file's (quote_date, underlying) slices, INSERT the file, one
  transaction) without reading any price back. ``INSERT ... ON CONFLICT DO
  UPDATE`` is not used because it needs SELECT on every column.
* No grant to the app roles, no view, no catalog entry. The orchestrator
  reads it only through the optional ``option_quotes_ro`` role (md/0012).
* The optional reader tenant of md/0010 gets SELECT when it exists.

Revision ID: 0011_option_eod_quotes
Revises: 0010_notes_tenant
Create Date: 2026-11-02
"""

from __future__ import annotations

from collections.abc import Sequence

from alembic import op

revision: str = "0011_option_eod_quotes"
down_revision: str | None = "0010_notes_tenant"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_TABLE = "md.option_eod_quotes"
_TENANT_ROLE = "notes_rw"
COMMENT = (
    "Optional end-of-day option quotes loaded from a file (md-ingester option-eod). "
    "Usually licensed data: not exposed by the catalog or the read service; "
    "readable only by the optional option_quotes_ro role."
)


def upgrade() -> None:
    op.execute(
        f"""
        CREATE TABLE {_TABLE} (
          underlying_symbol   text        NOT NULL,
          quote_date          date        NOT NULL,
          root                text        NOT NULL,
          expiration          date        NOT NULL,
          strike              numeric     NOT NULL,
          option_type         char(1)     NOT NULL CHECK (option_type IN ('C', 'P')),
          open                numeric,
          high                numeric,
          low                 numeric,
          close               numeric,
          trade_volume        integer,
          bid_size_1545       integer,
          bid_1545            numeric,
          ask_size_1545       integer,
          ask_1545            numeric,
          underlying_bid_1545 numeric,
          underlying_ask_1545 numeric,
          bid_size_eod        integer,
          bid_eod             numeric,
          ask_size_eod        integer,
          ask_eod             numeric,
          underlying_bid_eod  numeric,
          underlying_ask_eod  numeric,
          vwap                numeric,
          open_interest       integer,
          delivery_code       text,
          source              text        NOT NULL DEFAULT 'file',
          license             text        NOT NULL DEFAULT 'unspecified',
          order_ref           text,
          loaded_at           timestamptz NOT NULL DEFAULT now(),
          PRIMARY KEY (underlying_symbol, quote_date, root, expiration, strike, option_type)
        )
        """
    )
    op.execute(
        f"CREATE INDEX option_eod_quotes_date_idx ON {_TABLE} (quote_date, underlying_symbol)"
    )
    op.execute(f"COMMENT ON TABLE {_TABLE} IS '{COMMENT}'")
    # Undo the md default privileges (0001_init: md_rw full, md_ro SELECT)
    # and PUBLIC, then grant exactly what is intended.
    op.execute(f"REVOKE ALL ON {_TABLE} FROM PUBLIC, md_ro, md_rw")
    op.execute(f"GRANT INSERT, DELETE ON {_TABLE} TO md_rw")
    op.execute(
        "GRANT SELECT (underlying_symbol, quote_date, root, expiration, strike, option_type) "
        f"ON {_TABLE} TO md_rw"
    )
    tenant = (
        op.get_bind()
        .exec_driver_sql(f"SELECT 1 FROM pg_roles WHERE rolname = '{_TENANT_ROLE}'")  # noqa: S608
        .first()
    )
    if tenant:
        # md/0010's default privileges gave the tenant SELECT; keep it.
        op.execute(f"GRANT SELECT ON {_TABLE} TO {_TENANT_ROLE}")


def downgrade() -> None:
    op.execute(f"DROP TABLE IF EXISTS {_TABLE}")
