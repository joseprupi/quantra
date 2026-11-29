"""option_sheets: curves by reference (``discount_curve_id`` / ``dividend_curve_id``)

A sheet now references the curves it is read with like every other object in
the portal, instead of carrying a ``rates`` blob (a flat rate or an inline zero
curve copied from wherever the sheet came from):

* ``discount_curve_id`` / ``dividend_curve_id`` — optional uuid refs to
  ``app.curves`` (owner-scoped; the route checks on every write that the curve
  exists and is live). ``ON DELETE SET NULL``: curves are soft-deleted by the
  API, so the FK only matters for a hard delete by a database administrator.
* ``rates`` is DROPPED. Its content is not lost: every non-null ``rates`` moves
  into ``provenance.rates`` (unless the provenance already has a ``rates``
  key), so the stored record of "what curve the prices were computed on" stays
  readable in the provenance and in the audit trail.

Existing 0.7.3 rows (the seeded synthetic + published sheets) keep working
with no curve reference; the seed re-creates the synthetic sheets on a curve
only under names that are absent (``runbooks/upgrade_to_0.7.4.md``).

Downgrade: re-adds ``rates`` filled back from ``provenance.rates`` and drops
the two reference columns.

Revision ID: 0018_option_sheet_curve_refs
Revises: 0017_option_sheets
Create Date: 2026-11-12
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0018_option_sheet_curve_refs"
down_revision: str | None = "0017_option_sheets"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_TABLE = "option_sheets"
_REFS = ("discount_curve_id", "dividend_curve_id")


def upgrade() -> None:
    for column in _REFS:
        op.add_column(
            _TABLE,
            sa.Column(
                column,
                postgresql.UUID(as_uuid=True),
                sa.ForeignKey("app.curves.id", ondelete="SET NULL"),
                nullable=True,
            ),
            schema="app",
        )
        op.create_index(f"ix_{_TABLE}_{column}", _TABLE, [column], schema="app")
    # Keep the provenance: the old ``rates`` blob moves into provenance.rates.
    op.execute(
        f"""
        UPDATE app.{_TABLE}
           SET provenance = provenance || jsonb_build_object('rates', rates)
         WHERE rates IS NOT NULL
           AND NOT (provenance ? 'rates')
        """  # noqa: S608 -- fixed table name
    )
    op.drop_constraint("option_sheets_rates_object", _TABLE, schema="app", type_="check")
    op.drop_column(_TABLE, "rates", schema="app")


def downgrade() -> None:
    op.add_column(
        _TABLE,
        sa.Column("rates", postgresql.JSONB(astext_type=sa.Text()), nullable=True),
        schema="app",
    )
    op.create_check_constraint(
        "option_sheets_rates_object",
        _TABLE,
        "rates IS NULL OR jsonb_typeof(rates) = 'object'",
        schema="app",
    )
    op.execute(
        f"""
        UPDATE app.{_TABLE}
           SET rates = provenance -> 'rates'
         WHERE jsonb_typeof(provenance -> 'rates') = 'object'
        """  # noqa: S608 -- fixed table name
    )
    for column in reversed(_REFS):
        op.drop_index(f"ix_{_TABLE}_{column}", table_name=_TABLE, schema="app")
        op.drop_column(_TABLE, column, schema="app")
