"""portfolio: the cash pass of a P&L report

``pnl_reports.cash_run_id``: the pass that prices the common trades on snapshot
A at A's date with their cash flows, so the report can tell coupons settled
between the two dates from carry (``docs/portfolio.md``, "P&L reports",
"Cash"). ``pnl_lines.cash``: the cash the trade settled in (A, B], in its
currency, and ``cash_reporting`` in the book currency.

Revision ID: 0031_pnl_cash_pass
Revises: 0030_option_sheet_cubes
Create Date: 2026-11-21
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0031_pnl_cash_pass"
down_revision: str | None = "0030_option_sheet_cubes"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "pnl_reports",
        sa.Column("cash_run_id", postgresql.UUID(as_uuid=True), nullable=True),
        schema="app",
    )
    op.add_column("pnl_lines", sa.Column("cash", sa.Double(), nullable=True), schema="app")
    op.add_column(
        "pnl_lines", sa.Column("cash_reporting", sa.Double(), nullable=True), schema="app"
    )


def downgrade() -> None:
    op.drop_column("pnl_lines", "cash_reporting", schema="app")
    op.drop_column("pnl_lines", "cash", schema="app")
    op.drop_column("pnl_reports", "cash_run_id", schema="app")
