"""portfolio: a run result can be timed_out

A trade whose engine request ran past the run's deadline is ``timed_out``,
its own status (not ``failed``): the engine keeps computing it after the
caller gave up, so a timed-out expensive trade is not sent again by the run
(``docs/portfolio.md``, "Load control").

Revision ID: 0033_run_results_timed_out
Revises: 0032_eod_snapshot_rebuild
Create Date: 2026-11-21
"""

from __future__ import annotations

from collections.abc import Sequence

from alembic import op

revision: str = "0033_run_results_timed_out"
down_revision: str | None = "0032_eod_snapshot_rebuild"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.drop_constraint("run_results_status_valid", "run_results", schema="app", type_="check")
    op.create_check_constraint(
        "run_results_status_valid",
        "run_results",
        "status IN ('priced', 'refused', 'failed', 'timed_out')",
        schema="app",
    )


def downgrade() -> None:
    op.execute("UPDATE app.run_results SET status = 'failed' WHERE status = 'timed_out'")
    op.drop_constraint("run_results_status_valid", "run_results", schema="app", type_="check")
    op.create_check_constraint(
        "run_results_status_valid",
        "run_results",
        "status IN ('priced', 'refused', 'failed')",
        schema="app",
    )
