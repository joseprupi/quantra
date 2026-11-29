"""commodities: spot price builds and basis contracts

Engine 0.17.0-commodities.3 (preview) builds a spot price's forward points
from average-price quotes and prices a futures contract as a basis to another
contract (``POST /build-commodity-curves``: ``curves[].spot``,
``curves[].basis``). Three nullable / defaulted columns, no data change:

* ``commodity_spot_prices.average_quotes`` (jsonb array, default ``[]``):
  average-price quotes on the spot (no ``nearby`` / roll: a spot price has
  no months). A point without ``price`` is now a point to be built.
* ``commodity_spot_prices.rule`` (text, NULL): ``Flat`` or ``Smooth`` when the
  quotes leave points open.
* ``commodity_curves.basis`` (jsonb object, NULL): the curve is priced as a
  basis to another stored commodity curve (``base_commodity_curve_id``,
  ``base_price``, offset / nearby / roll, ``quotes[{month, value}]``).

Existing rows read exactly as before (empty quotes, no rule, no basis).

Revision ID: 0022_commodity_spot_basis
Revises: 0021_commodities
Create Date: 2026-11-19
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0022_commodity_spot_basis"
down_revision: str | None = "0021_commodities"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "commodity_spot_prices",
        sa.Column(
            "average_quotes",
            postgresql.JSONB(astext_type=sa.Text()),
            nullable=False,
            server_default=sa.text("'[]'::jsonb"),
        ),
        schema="app",
    )
    op.add_column(
        "commodity_spot_prices", sa.Column("rule", sa.Text(), nullable=True), schema="app"
    )
    op.create_check_constraint(
        "commodity_spot_prices_average_quotes_array",
        "commodity_spot_prices",
        "jsonb_typeof(average_quotes) = 'array'",
        schema="app",
    )
    op.add_column(
        "commodity_curves",
        sa.Column("basis", postgresql.JSONB(astext_type=sa.Text()), nullable=True),
        schema="app",
    )
    op.create_check_constraint(
        "commodity_curves_basis_object",
        "commodity_curves",
        "basis IS NULL OR jsonb_typeof(basis) = 'object'",
        schema="app",
    )


def downgrade() -> None:
    op.drop_constraint(
        "commodity_curves_basis_object", "commodity_curves", schema="app", type_="check"
    )
    op.drop_column("commodity_curves", "basis", schema="app")
    op.drop_constraint(
        "commodity_spot_prices_average_quotes_array",
        "commodity_spot_prices",
        schema="app",
        type_="check",
    )
    op.drop_column("commodity_spot_prices", "rule", schema="app")
    op.drop_column("commodity_spot_prices", "average_quotes", schema="app")
