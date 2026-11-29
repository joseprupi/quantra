"""portfolio: valuation runs and their results

Portfolio P2 (``docs/portfolio.md``, "Runs").

* ``runs``: one valuation of a book on a frozen market snapshot. Written by the
  API (``queued``) and the runner process (claim, progress, timing, finish).
  Immutable apart from the runner columns and ``cancel_requested``; not
  enrolled in the audit trail (its life cycle is the record). Queue columns:
  ``heartbeat_at`` (the runner that holds the run touches it), ``claimed_by``,
  ``attempts`` (a stale run is re-queued once), ``position_ids`` (a rerun of a
  subset; NULL = every position of the book). Runners claim with
  ``SELECT ... FOR UPDATE SKIP LOCKED`` on ``ix_runs_queue``.
* ``run_results``: one row per position of a run (``(run_id, position_id)``),
  the trade as priced (record id, priced row id, name, quantity), the status
  (``priced`` / ``refused`` / ``failed``), the NPV, the position value in the
  book currency when the snapshot has the FX rate, the measures, optional
  flows, the pricing-history row and a typed error.
* ``run_tasks``: the work units of a run. The runner that claims a queued run
  splits its positions (one product kind per task, a few batches each) in the
  same transaction; any runner then claims tasks with ``FOR UPDATE SKIP
  LOCKED``, so several runners share one run. A task holds its positions'
  ids and their order in the run (``seqs``), a heartbeat, attempts (a stale
  task is re-queued once) and its timing (``stats``).
* ``books.eod``: the end-of-day valuation job values every book flagged.
* ``pricing_history.run_id``: the run that wrote the row (NULL outside runs).
* Role connection limits: the runner is a second kind of process on the
  ``app_rw`` / ``app_ro`` roles (compose service ``runner``, pools of 8
  ``app_rw`` and 12 ``app_ro`` connections). ``app_rw`` 30 -> 62 and
  ``app_ro`` 15 -> 63 allow the orchestrator plus four runners; the compose
  files raise Postgres' ``max_connections`` to 200 to keep ``sum(limits) +
  headroom <= max_connections`` (62 + 63 + 25 + 8 + 10 = 168).

Revision ID: 0026_valuation_runs
Revises: 0025_trade_lists
Create Date: 2026-11-20
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0026_valuation_runs"
down_revision: str | None = "0025_trade_lists"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_PRODUCT_KINDS = (
    "'swaps_ir', 'swaptions', 'bonds_fixed', 'bonds_floating', 'cds', "
    "'equity_options', 'swaps_inflation', 'fx_forwards', 'commodity_swaps'"
)


def _jsonb(name: str, default: str, *, nullable: bool = False) -> sa.Column[object]:
    return sa.Column(
        name,
        postgresql.JSONB(astext_type=sa.Text()),
        nullable=nullable,
        server_default=sa.text(f"'{default}'::jsonb") if default else None,
    )


# Orchestrator (20 + 10 / 10 + 5) plus four runners (4 + 4 / 8 + 4 each).
_APP_RW_LIMIT = 30 + 4 * 8
_APP_RO_LIMIT = 15 + 4 * 12
# 0008's values, restored on downgrade.
_APP_RW_LIMIT_0008 = 30
_APP_RO_LIMIT_0008 = 15


def upgrade() -> None:
    op.create_table(
        "runs",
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
        sa.Column("kind", sa.Text(), nullable=False, server_default=sa.text("'valuation'")),
        sa.Column("book_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("market_snapshot_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("as_of", sa.Date(), nullable=False),
        _jsonb("config", "{}"),
        sa.Column("status", sa.Text(), nullable=False, server_default=sa.text("'queued'")),
        _jsonb(
            "progress",
            '{"total": 0, "done": 0, "priced": 0, "refused": 0, "failed": 0}',
        ),
        _jsonb("timing", "{}"),
        sa.Column("engine_version", sa.Text(), nullable=True),
        sa.Column("platform_version", sa.Text(), nullable=True),
        sa.Column("created_by", sa.Text(), nullable=True),
        _jsonb("manifest", "{}"),
        _jsonb("error", "", nullable=True),
        sa.Column("source_run_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("position_ids", postgresql.ARRAY(postgresql.UUID(as_uuid=True)), nullable=True),
        sa.Column(
            "cancel_requested", sa.Boolean(), nullable=False, server_default=sa.text("false")
        ),
        sa.Column("claimed_by", sa.Text(), nullable=True),
        sa.Column("heartbeat_at", sa.TIMESTAMP(timezone=True), nullable=True),
        sa.Column("attempts", sa.Integer(), nullable=False, server_default=sa.text("0")),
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
        sa.CheckConstraint("kind IN ('valuation')", name="runs_kind_valid"),
        sa.CheckConstraint(
            "status IN ('queued', 'running', 'done', 'failed', 'cancelled')",
            name="runs_status_valid",
        ),
        sa.CheckConstraint("jsonb_typeof(config) = 'object'", name="runs_config_object"),
        schema="app",
    )
    op.create_index("ix_runs_owner_created", "runs", ["owner_uid", "created_at"], schema="app")
    op.create_index("ix_runs_book", "runs", ["book_id"], schema="app")
    op.create_index(
        "ix_runs_queue",
        "runs",
        ["created_at"],
        schema="app",
        postgresql_where=sa.text("status = 'queued'"),
    )
    op.create_index(
        "ix_runs_running",
        "runs",
        ["heartbeat_at"],
        schema="app",
        postgresql_where=sa.text("status = 'running'"),
    )
    op.execute(
        """
        CREATE TRIGGER runs_set_updated_at
          BEFORE UPDATE ON app.runs
          FOR EACH ROW EXECUTE FUNCTION app.set_updated_at();
        """
    )

    op.create_table(
        "run_results",
        sa.Column(
            "run_id",
            postgresql.UUID(as_uuid=True),
            sa.ForeignKey("app.runs.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("position_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("seq", sa.Integer(), nullable=False),
        sa.Column("book_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("product_kind", sa.Text(), nullable=False),
        sa.Column("trade_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("priced_trade_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("trade_name", sa.Text(), nullable=True),
        sa.Column("quantity", sa.Double(), nullable=False),
        sa.Column("status", sa.Text(), nullable=False),
        sa.Column("npv", sa.Double(), nullable=True),
        sa.Column("currency", sa.Text(), nullable=True),
        sa.Column("position_npv", sa.Double(), nullable=True),
        sa.Column("npv_reporting", sa.Double(), nullable=True),
        sa.Column("reporting_currency", sa.Text(), nullable=True),
        sa.Column("fx_rate", sa.Double(), nullable=True),
        sa.Column("fx_missing", sa.Boolean(), nullable=False, server_default=sa.text("false")),
        _jsonb("measures", "{}"),
        _jsonb("flows", "", nullable=True),
        sa.Column("pricing_history_id", postgresql.UUID(as_uuid=True), nullable=True),
        _jsonb("error", "", nullable=True),
        sa.Column("batch_size", sa.Integer(), nullable=True),
        sa.Column(
            "created_at",
            sa.TIMESTAMP(timezone=True),
            nullable=False,
            server_default=sa.text("now()"),
        ),
        sa.PrimaryKeyConstraint("run_id", "position_id", name="pk_run_results"),
        sa.CheckConstraint(
            "status IN ('priced', 'refused', 'failed')", name="run_results_status_valid"
        ),
        sa.CheckConstraint(
            f"product_kind IN ({_PRODUCT_KINDS})", name="run_results_product_kind_valid"
        ),
        schema="app",
    )
    op.create_index("ix_run_results_run_seq", "run_results", ["run_id", "seq"], schema="app")
    op.create_index("ix_run_results_run_status", "run_results", ["run_id", "status"], schema="app")

    op.create_table(
        "run_tasks",
        sa.Column(
            "id",
            postgresql.UUID(as_uuid=True),
            primary_key=True,
            server_default=sa.text("public.gen_random_uuid()"),
        ),
        sa.Column(
            "run_id",
            postgresql.UUID(as_uuid=True),
            sa.ForeignKey("app.runs.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("task_no", sa.Integer(), nullable=False),
        sa.Column("product_kind", sa.Text(), nullable=False),
        sa.Column("position_ids", postgresql.ARRAY(postgresql.UUID(as_uuid=True)), nullable=False),
        sa.Column("seqs", postgresql.ARRAY(sa.Integer()), nullable=False),
        sa.Column("status", sa.Text(), nullable=False, server_default=sa.text("'queued'")),
        sa.Column("claimed_by", sa.Text(), nullable=True),
        sa.Column("heartbeat_at", sa.TIMESTAMP(timezone=True), nullable=True),
        sa.Column("attempts", sa.Integer(), nullable=False, server_default=sa.text("0")),
        _jsonb("stats", "{}"),
        _jsonb("error", "", nullable=True),
        sa.Column("started_at", sa.TIMESTAMP(timezone=True), nullable=True),
        sa.Column("finished_at", sa.TIMESTAMP(timezone=True), nullable=True),
        sa.CheckConstraint(
            "status IN ('queued', 'running', 'done', 'failed', 'cancelled')",
            name="run_tasks_status_valid",
        ),
        sa.UniqueConstraint("run_id", "task_no", name="uq_run_tasks_run_task_no"),
        schema="app",
    )
    op.create_index(
        "ix_run_tasks_queue",
        "run_tasks",
        ["run_id", "task_no"],
        schema="app",
        postgresql_where=sa.text("status = 'queued'"),
    )
    op.create_index(
        "ix_run_tasks_running",
        "run_tasks",
        ["heartbeat_at"],
        schema="app",
        postgresql_where=sa.text("status = 'running'"),
    )

    op.add_column(
        "books",
        sa.Column("eod", sa.Boolean(), nullable=False, server_default=sa.text("false")),
        schema="app",
    )

    op.add_column(
        "pricing_history",
        sa.Column("run_id", postgresql.UUID(as_uuid=True), nullable=True),
        schema="app",
    )
    op.execute(f"ALTER ROLE app_rw CONNECTION LIMIT {_APP_RW_LIMIT}")
    op.execute(f"ALTER ROLE app_ro CONNECTION LIMIT {_APP_RO_LIMIT}")
    op.create_index(
        "ix_pricing_history_run_id",
        "pricing_history",
        ["run_id"],
        schema="app",
        postgresql_where=sa.text("run_id IS NOT NULL"),
    )


def downgrade() -> None:
    op.execute(f"ALTER ROLE app_rw CONNECTION LIMIT {_APP_RW_LIMIT_0008}")
    op.execute(f"ALTER ROLE app_ro CONNECTION LIMIT {_APP_RO_LIMIT_0008}")
    op.drop_index("ix_pricing_history_run_id", table_name="pricing_history", schema="app")
    op.drop_column("pricing_history", "run_id", schema="app")
    op.drop_column("books", "eod", schema="app")
    op.drop_table("run_tasks", schema="app")
    op.drop_table("run_results", schema="app")
    op.execute("DROP TRIGGER IF EXISTS runs_set_updated_at ON app.runs")
    op.drop_table("runs", schema="app")
