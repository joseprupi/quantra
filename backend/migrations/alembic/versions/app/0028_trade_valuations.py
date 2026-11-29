"""portfolio: valuations of one trade over time

``GET /v1/{product}/{id}/valuations`` (``docs/portfolio.md``, "Valuations per
trade") reads the ``app.pricing_history`` rows of one trade by its priced row,
ordered by ``as_of``. One partial index on ``(trade_entity_type,
trade_entity_id, as_of)`` over the rows that name a trade (inline pricing
calls leave ``trade_entity_id`` NULL and are not indexed) turns that read into
an index range scan however many runs the table holds.

Revision ID: 0028_trade_valuations
Revises: 0027_pnl_reports
Create Date: 2026-11-20
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0028_trade_valuations"
down_revision: str | None = "0027_pnl_reports"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_index(
        "ix_pricing_history_trade_as_of",
        "pricing_history",
        ["trade_entity_type", "trade_entity_id", "as_of"],
        schema="app",
        postgresql_where=sa.text("trade_entity_id IS NOT NULL"),
    )


def downgrade() -> None:
    op.drop_index("ix_pricing_history_trade_as_of", table_name="pricing_history", schema="app")
