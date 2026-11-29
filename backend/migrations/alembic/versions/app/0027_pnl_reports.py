"""portfolio: P&L reports between two valuation runs

Portfolio P3 (``docs/portfolio.md``, "P&L reports").

* ``runs.kind`` gains ``pnl_roll``: the common trades of a P&L report priced
  on the older run's market snapshot at the newer run's date (the carry
  pass), and, with ``explain_by_factor``, the same with one market object at
  its newer version (one run per changed object). Executed by the runner like
  a valuation run. ``runs.pin`` holds how such a run alters its snapshot
  (objects at other versions, quotes taken from another snapshot);
  ``runs.pnl_report_id`` names the report that queued it.
* ``pnl_reports``: one report of a book between run A (older) and run B
  (newer). Written by the API (``queued``) and the runner (which waits for
  the two runs, queues the roll pass, then computes the report). ``summary``
  holds the totals, the explain, the breakdowns and the context; soft delete.
* ``pnl_lines``: one row per trade of the report (``(report_id, seq)``): the
  two NPVs, the P&L, its explain (carry, market, residual, per factor), the
  category (common / new / removed / amended) and status (ok / residual /
  excluded).

Revision ID: 0027_pnl_reports
Revises: 0026_valuation_runs
Create Date: 2026-11-21
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0027_pnl_reports"
down_revision: str | None = "0026_valuation_runs"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def _jsonb(name: str, default: str, *, nullable: bool = False) -> sa.Column[object]:
    return sa.Column(
        name,
        postgresql.JSONB(astext_type=sa.Text()),
        nullable=nullable,
        server_default=sa.text(f"'{default}'::jsonb") if default else None,
    )


def _uuid(name: str, *, nullable: bool = True) -> sa.Column[object]:
    return sa.Column(name, postgresql.UUID(as_uuid=True), nullable=nullable)


def upgrade() -> None:
    op.drop_constraint("runs_kind_valid", "runs", schema="app", type_="check")
    op.create_check_constraint(
        "runs_kind_valid", "runs", "kind IN ('valuation', 'pnl_roll')", schema="app"
    )
    op.add_column("runs", _jsonb("pin", "", nullable=True), schema="app")
    op.add_column("runs", _uuid("pnl_report_id"), schema="app")

    op.create_table(
        "pnl_reports",
        sa.Column(
            "id",
            postgresql.UUID(as_uuid=True),
            primary_key=True,
            server_default=sa.text("public.gen_random_uuid()"),
        ),
        sa.Column(
            "owner_uid",
            sa.Text(),
            sa.ForeignKey("app.users.uid", ondelete="RESTRICT"),
            nullable=False,
        ),
        _uuid("book_id", nullable=False),
        sa.Column(
            "run_a_id",
            postgresql.UUID(as_uuid=True),
            sa.ForeignKey("app.runs.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column(
            "run_b_id",
            postgresql.UUID(as_uuid=True),
            sa.ForeignKey("app.runs.id", ondelete="CASCADE"),
            nullable=False,
        ),
        _uuid("market_snapshot_a_id", nullable=False),
        _uuid("market_snapshot_b_id", nullable=False),
        sa.Column("as_of_a", sa.Date(), nullable=False),
        sa.Column("as_of_b", sa.Date(), nullable=False),
        sa.Column(
            "explain_by_factor", sa.Boolean(), nullable=False, server_default=sa.text("false")
        ),
        sa.Column("status", sa.Text(), nullable=False, server_default=sa.text("'queued'")),
        sa.Column("stage", sa.Text(), nullable=False, server_default=sa.text("'runs'")),
        _jsonb("progress", "{}"),
        _uuid("roll_run_id"),
        _jsonb("factor_runs", "[]"),
        _jsonb("context", "{}"),
        _jsonb("summary", "", nullable=True),
        _jsonb("timing", "{}"),
        _jsonb("error", "", nullable=True),
        sa.Column("created_by", sa.Text(), nullable=True),
        sa.Column("claimed_by", sa.Text(), nullable=True),
        sa.Column("heartbeat_at", sa.TIMESTAMP(timezone=True), nullable=True),
        sa.Column("deleted_at", sa.TIMESTAMP(timezone=True), nullable=True),
        sa.Column(
            "created_at",
            sa.TIMESTAMP(timezone=True),
            nullable=False,
            server_default=sa.text("now()"),
        ),
        sa.Column(
            "updated_at",
            sa.TIMESTAMP(timezone=True),
            nullable=False,
            server_default=sa.text("now()"),
        ),
        sa.CheckConstraint(
            "status IN ('queued', 'running', 'done', 'failed')", name="pnl_reports_status_valid"
        ),
        sa.CheckConstraint(
            "stage IN ('runs', 'roll', 'report', 'finished')", name="pnl_reports_stage_valid"
        ),
        schema="app",
    )
    op.create_index(
        "ix_pnl_reports_owner_created", "pnl_reports", ["owner_uid", "created_at"], schema="app"
    )
    op.create_index("ix_pnl_reports_book", "pnl_reports", ["book_id"], schema="app")
    op.create_index(
        "ix_pnl_reports_active",
        "pnl_reports",
        ["created_at"],
        schema="app",
        postgresql_where=sa.text("status IN ('queued', 'running') AND deleted_at IS NULL"),
    )
    op.execute(
        """
        CREATE TRIGGER pnl_reports_set_updated_at
          BEFORE UPDATE ON app.pnl_reports
          FOR EACH ROW EXECUTE FUNCTION app.set_updated_at();
        """
    )

    op.create_table(
        "pnl_lines",
        sa.Column(
            "report_id",
            postgresql.UUID(as_uuid=True),
            sa.ForeignKey("app.pnl_reports.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("seq", sa.Integer(), nullable=False),
        sa.Column("category", sa.Text(), nullable=False),
        sa.Column("status", sa.Text(), nullable=False),
        _uuid("position_a_id"),
        _uuid("position_b_id"),
        _uuid("book_id"),
        sa.Column("book_name", sa.Text(), nullable=True),
        sa.Column("product_kind", sa.Text(), nullable=False),
        _uuid("trade_id", nullable=False),
        _uuid("priced_trade_id"),
        sa.Column("trade_name", sa.Text(), nullable=True),
        sa.Column("counterparty", sa.Text(), nullable=True),
        sa.Column("currency", sa.Text(), nullable=True),
        sa.Column("quantity_a", sa.Double(), nullable=True),
        sa.Column("quantity_b", sa.Double(), nullable=True),
        sa.Column("npv_a", sa.Double(), nullable=True),
        sa.Column("npv_b", sa.Double(), nullable=True),
        sa.Column("npv_roll", sa.Double(), nullable=True),
        sa.Column("pnl", sa.Double(), nullable=True),
        sa.Column("carry", sa.Double(), nullable=True),
        sa.Column("market", sa.Double(), nullable=True),
        sa.Column("residual", sa.Double(), nullable=True),
        sa.Column("fx_rate", sa.Double(), nullable=True),
        sa.Column("fx_missing", sa.Boolean(), nullable=False, server_default=sa.text("false")),
        sa.Column("pnl_reporting", sa.Double(), nullable=True),
        sa.Column("carry_reporting", sa.Double(), nullable=True),
        sa.Column("market_reporting", sa.Double(), nullable=True),
        sa.Column("residual_reporting", sa.Double(), nullable=True),
        _jsonb("factors", "", nullable=True),
        sa.Column("driver", sa.Text(), nullable=True),
        _jsonb("error", "", nullable=True),
        _uuid("pricing_history_a_id"),
        _uuid("pricing_history_b_id"),
        sa.PrimaryKeyConstraint("report_id", "seq", name="pk_pnl_lines"),
        sa.CheckConstraint(
            "category IN ('common', 'new', 'removed', 'amended')", name="pnl_lines_category_valid"
        ),
        sa.CheckConstraint(
            "status IN ('ok', 'residual', 'excluded')", name="pnl_lines_status_valid"
        ),
        schema="app",
    )
    op.create_index(
        "ix_pnl_lines_report_status", "pnl_lines", ["report_id", "status"], schema="app"
    )


def downgrade() -> None:
    op.drop_table("pnl_lines", schema="app")
    op.execute("DROP TRIGGER IF EXISTS pnl_reports_set_updated_at ON app.pnl_reports")
    op.drop_table("pnl_reports", schema="app")
    op.drop_column("runs", "pnl_report_id", schema="app")
    op.drop_column("runs", "pin", schema="app")
    op.execute("DELETE FROM app.runs WHERE kind <> 'valuation'")
    op.drop_constraint("runs_kind_valid", "runs", schema="app", type_="check")
    op.create_check_constraint(
        "runs_kind_valid", "runs", "kind IN ('valuation')", schema="app"
    )
