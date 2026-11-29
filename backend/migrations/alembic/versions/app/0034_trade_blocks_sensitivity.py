"""portfolio: stored per-trade blocks; sensitivity and block-build runs

* ``trade_blocks``: one row per trade and block key. A block is the trade's
  engine table packed alone (``runs/fb_blocks.py``); a valuation run
  assembles its engine requests from stored blocks (``RUN_TRADE_BLOCKS=store``).
  ``block_key`` = a hash of the schema key (engine schema, flatbuffers
  package, builder revision), the market context the trade table reads
  (index conventions, a CDS's as_of, ...: ``context_key``) and the version of
  the trade (both rows' ``updated_at``: the position's trade record and the
  row it prices). A run uses a block only when every part equals what a fresh
  build would use (checked by the read's join on the trade rows: an amended
  or deleted trade's block is never read); superseded rows are pruned on
  write and by a block-build run.
* ``runs.kind`` gains ``sensitivity`` (base valuation + one scenario per
  bumped curve quote) and ``block_build`` (builds the stored blocks of a
  book, no result rows); ``runs.sensitivity`` holds the bump and the planned
  scenarios.
* ``run_sensitivities``: per (run, position) the scenarios that re-priced the
  trade, as parallel arrays (scenario index, scenario NPV per unit, delta of
  the position NPV):
  27,519 rows for the rates desk instead of one row per (trade, scenario).

Revision ID: 0034_trade_blocks_sensitivity
Revises: 0033_run_results_timed_out
Create Date: 2026-11-22
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0034_trade_blocks_sensitivity"
down_revision: str | None = "0033_run_results_timed_out"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_KINDS_OLD = "kind IN ('valuation', 'pnl_roll')"
_KINDS_NEW = "kind IN ('valuation', 'pnl_roll', 'sensitivity', 'block_build')"


def upgrade() -> None:
    op.create_table(
        "trade_blocks",
        sa.Column("owner_uid", sa.Text(), nullable=False),
        sa.Column("trade_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("block_key", sa.Text(), nullable=False),
        sa.Column("product_kind", sa.Text(), nullable=False),
        sa.Column("priced_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("record_updated_at", sa.TIMESTAMP(timezone=True), nullable=False),
        sa.Column("priced_updated_at", sa.TIMESTAMP(timezone=True), nullable=False),
        sa.Column("schema_key", sa.Text(), nullable=False),
        sa.Column("context_key", sa.Text(), nullable=False),
        sa.Column("market_key", sa.Text(), nullable=False),
        sa.Column("name", sa.Text(), nullable=True),
        sa.Column("currency", sa.Text(), nullable=True),
        sa.Column(
            "routing",
            postgresql.JSONB(astext_type=sa.Text()),
            nullable=False,
            server_default=sa.text("'{}'::jsonb"),
        ),
        sa.Column("block", sa.LargeBinary(), nullable=False),
        sa.Column("table_off", sa.Integer(), nullable=False),
        sa.Column(
            "built_at",
            sa.TIMESTAMP(timezone=True),
            nullable=False,
            server_default=sa.text("now()"),
        ),
        sa.PrimaryKeyConstraint("owner_uid", "trade_id", "block_key", name="pk_trade_blocks"),
        schema="app",
    )
    op.create_index(
        "ix_trade_blocks_owner_built", "trade_blocks", ["owner_uid", "built_at"], schema="app"
    )

    op.drop_constraint("runs_kind_valid", "runs", schema="app", type_="check")
    op.create_check_constraint("runs_kind_valid", "runs", _KINDS_NEW, schema="app")
    op.add_column(
        "runs",
        sa.Column("sensitivity", postgresql.JSONB(astext_type=sa.Text()), nullable=True),
        schema="app",
    )

    op.create_table(
        "run_sensitivities",
        sa.Column(
            "run_id",
            postgresql.UUID(as_uuid=True),
            sa.ForeignKey("app.runs.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("position_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("book_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("product_kind", sa.Text(), nullable=False),
        sa.Column("trade_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("trade_name", sa.Text(), nullable=True),
        sa.Column("currency", sa.Text(), nullable=True),
        sa.Column("scenarios", postgresql.ARRAY(sa.Integer()), nullable=False),
        sa.Column("npvs", postgresql.ARRAY(sa.Double()), nullable=False),
        sa.Column("deltas", postgresql.ARRAY(sa.Double()), nullable=False),
        sa.Column(
            "errors",
            postgresql.JSONB(astext_type=sa.Text()),
            nullable=True,
        ),
        sa.PrimaryKeyConstraint("run_id", "position_id", name="pk_run_sensitivities"),
        schema="app",
    )


def downgrade() -> None:
    op.drop_table("run_sensitivities", schema="app")
    op.execute("DELETE FROM app.runs WHERE kind IN ('sensitivity', 'block_build')")
    op.drop_column("runs", "sensitivity", schema="app")
    op.drop_constraint("runs_kind_valid", "runs", schema="app", type_="check")
    op.create_check_constraint("runs_kind_valid", "runs", _KINDS_OLD, schema="app")
    op.drop_index("ix_trade_blocks_owner_built", table_name="trade_blocks", schema="app")
    op.drop_table("trade_blocks", schema="app")
