"""market snapshots: frozen index fixings read from market-data series

An index may read its past fixings from a market-data series
(``body.fixings_source``, ``docs/market-data.md``, "Index fixings"). Freezing
a market snapshot that pins such an index also freezes that series' values
(``FIXINGS_LOOKBACK_DAYS`` up to the snapshot's ``as_of``), so pricing with
the snapshot reads the fixings it froze and never the live series.

* ``market_snapshot_fixings``: one row per series value
  (``canonical_id``, ``fixing_date``, ``value`` as stored in market data,
  ``units``, ``source``).

Revision ID: 0029_snapshot_fixings
Revises: 0028_trade_valuations
Create Date: 2026-11-21
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0029_snapshot_fixings"
down_revision: str | None = "0028_trade_valuations"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "market_snapshot_fixings",
        sa.Column(
            "snapshot_id",
            postgresql.UUID(as_uuid=True),
            sa.ForeignKey("app.market_snapshots.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("canonical_id", sa.Text(), nullable=False),
        sa.Column("fixing_date", sa.Date(), nullable=False),
        sa.Column("value", sa.Double(), nullable=False),
        sa.Column("units", sa.Text(), nullable=True),
        sa.Column("source", sa.Text(), nullable=True),
        sa.PrimaryKeyConstraint(
            "snapshot_id", "canonical_id", "fixing_date", name="pk_market_snapshot_fixings"
        ),
        schema="app",
    )


def downgrade() -> None:
    op.drop_table("market_snapshot_fixings", schema="app")
