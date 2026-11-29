"""portfolio: a second end-of-day snapshot for a date

The end-of-day job builds ``EOD <date> #2`` (``#3``...) when the day's
snapshot no longer covers the market objects the positions of the books
flagged ``eod`` read (objects created after it was built). The unique index
``uq_market_snapshots_owner_eod_active`` (one live ``auto_eod`` snapshot per
owner and date) is dropped; names stay unique per owner, which keeps the job
idempotent (``docs/portfolio.md``, "End of day").

Revision ID: 0032_eod_snapshot_rebuild
Revises: 0031_pnl_cash_pass
Create Date: 2026-11-21
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0032_eod_snapshot_rebuild"
down_revision: str | None = "0031_pnl_cash_pass"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.drop_index(
        "uq_market_snapshots_owner_eod_active", table_name="market_snapshots", schema="app"
    )
    op.create_index(
        "ix_market_snapshots_owner_eod",
        "market_snapshots",
        ["owner_uid", "as_of"],
        schema="app",
        postgresql_where=sa.text("source = 'auto_eod' AND deleted_at IS NULL"),
    )


def downgrade() -> None:
    op.drop_index("ix_market_snapshots_owner_eod", table_name="market_snapshots", schema="app")
    # Keep the most recent live end-of-day snapshot of each date; the others
    # are soft-deleted so the unique index can be rebuilt.
    op.execute(
        """
        UPDATE app.market_snapshots AS s SET deleted_at = now()
        WHERE s.source = 'auto_eod' AND s.deleted_at IS NULL AND EXISTS (
          SELECT 1 FROM app.market_snapshots AS n
          WHERE n.owner_uid = s.owner_uid AND n.as_of = s.as_of AND n.source = 'auto_eod'
            AND n.deleted_at IS NULL AND n.created_at > s.created_at)
        """
    )
    op.create_index(
        "uq_market_snapshots_owner_eod_active",
        "market_snapshots",
        ["owner_uid", "as_of"],
        unique=True,
        schema="app",
        postgresql_where=sa.text("source = 'auto_eod' AND deleted_at IS NULL"),
    )
