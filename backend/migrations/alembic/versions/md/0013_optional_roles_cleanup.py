"""remove unused optional roles; neutral option-quote defaults; ``skipped`` ingest status

Earlier versions of md/0010 and md/0012 created two LOGIN roles on every
install, with the role name as default password. Both are optional now
(created only when their password variable is set). On a database where
they exist but are not used, this revision removes them:

* tenant ``notes_rw`` + schema ``notes``: dropped when
  ``POSTGRES_NOTES_PASSWORD`` is unset AND schema ``notes`` holds no object.
  A schema with content is left alone (and reported in the migration log).
* reader ``option_quotes_ro``: dropped when
  ``POSTGRES_OPTION_QUOTES_PASSWORD`` is unset AND ``md.option_eod_quotes``
  is empty.

It also replaces the vendor-specific column defaults and table comment of
``md.option_eod_quotes`` with neutral ones (existing rows are unchanged),
and allows ``status = 'skipped'`` in ``md.ingestion_log`` (a source that
could not run for a reason that is not a failure, such as FRED without an
API key).

Revision ID: 0013_optional_roles_cleanup
Revises: 0012_option_quotes_reader
Create Date: 2026-11-16
"""

from __future__ import annotations

import os
from collections.abc import Sequence

from alembic import op

revision: str = "0013_optional_roles_cleanup"
down_revision: str | None = "0012_option_quotes_reader"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_TABLE = "md.option_eod_quotes"
_COMMENT = (
    "Optional end-of-day option quotes loaded from a file (md-ingester option-eod). "
    "Usually licensed data: not exposed by the catalog or the read service; "
    "readable only by the optional option_quotes_ro role."
)


def _scalar(sql: str) -> object:
    row = op.get_bind().exec_driver_sql(sql).first()
    return row[0] if row else None


def _role_exists(role: str) -> bool:
    return bool(_scalar(f"SELECT 1 FROM pg_roles WHERE rolname = '{role}'"))  # noqa: S608


def _drop_tenant() -> None:
    if os.environ.get("POSTGRES_NOTES_PASSWORD") or not _role_exists("notes_rw"):
        return
    objects = _scalar(
        "SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace "
        "WHERE n.nspname = 'notes'"
    )
    if objects:
        print(  # noqa: T201 - migration log line
            "md/0013: schema notes is not empty; role notes_rw and schema notes kept"
        )
        return
    op.execute("ALTER DEFAULT PRIVILEGES IN SCHEMA md REVOKE SELECT ON TABLES FROM notes_rw")
    # Drops the (empty) schema it owns and every privilege it holds here.
    op.execute("DROP OWNED BY notes_rw")
    op.execute("DROP ROLE notes_rw")


def _drop_option_reader() -> None:
    if os.environ.get("POSTGRES_OPTION_QUOTES_PASSWORD") or not _role_exists(
        "option_quotes_ro"
    ):
        return
    if _scalar(f"SELECT EXISTS (SELECT 1 FROM {_TABLE})"):  # noqa: S608
        print(  # noqa: T201 - migration log line
            "md/0013: md.option_eod_quotes has rows; role option_quotes_ro kept"
        )
        return
    op.execute("DROP OWNED BY option_quotes_ro")
    op.execute("DROP ROLE option_quotes_ro")


def upgrade() -> None:
    op.execute(f"ALTER TABLE {_TABLE} ALTER COLUMN source SET DEFAULT 'file'")
    op.execute(f"ALTER TABLE {_TABLE} ALTER COLUMN license SET DEFAULT 'unspecified'")
    op.execute(f"COMMENT ON TABLE {_TABLE} IS '{_COMMENT}'")

    op.execute("ALTER TABLE md.ingestion_log DROP CONSTRAINT ingestion_log_status_valid")
    op.execute(
        "ALTER TABLE md.ingestion_log ADD CONSTRAINT ingestion_log_status_valid "
        "CHECK (status IN ('running', 'success', 'partial', 'failed', 'skipped'))"
    )

    _drop_tenant()
    _drop_option_reader()


def downgrade() -> None:
    op.execute("DELETE FROM md.ingestion_log WHERE status = 'skipped'")
    op.execute("ALTER TABLE md.ingestion_log DROP CONSTRAINT ingestion_log_status_valid")
    op.execute(
        "ALTER TABLE md.ingestion_log ADD CONSTRAINT ingestion_log_status_valid "
        "CHECK (status IN ('running', 'success', 'partial', 'failed'))"
    )
    # Removed roles are not recreated: re-run md/0010 / md/0012 with their
    # password variables set to provision them.
