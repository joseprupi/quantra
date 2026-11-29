"""commodities .4: spot basis, common pricing

Engine 0.17.0-commodities.4 (preview) prices a spot price as a basis to
another spot price (``curves[].basis`` on a ``spot`` entry, quotes by date)
and prices two floating legs on their common pricing days
(``CommoditySwap.common_pricing``). Two columns, no data change:

* ``commodity_spot_prices.basis`` (jsonb object, NULL): the spot price is
  priced as a basis to another stored spot price (``base_spot_price_id``,
  ``quotes[{date, value}]``).
* ``commodity_swaps.common_pricing`` (boolean, default false).

The other .4 fields live inside existing JSON columns (``versus_base`` /
``base_nearby`` / ``base_roll_days_before_expiry`` on average quotes,
``observation`` on a futures leg's price). Existing rows read exactly as
before (no basis, each leg on its own pricing days).

Revision ID: 0023_commodities_4
Revises: 0022_commodity_spot_basis
Create Date: 2026-11-20
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0023_commodities_4"
down_revision: str | None = "0022_commodity_spot_basis"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "commodity_spot_prices",
        sa.Column("basis", postgresql.JSONB(astext_type=sa.Text()), nullable=True),
        schema="app",
    )
    op.create_check_constraint(
        "commodity_spot_prices_basis_object",
        "commodity_spot_prices",
        "basis IS NULL OR jsonb_typeof(basis) = 'object'",
        schema="app",
    )
    op.add_column(
        "commodity_swaps",
        sa.Column(
            "common_pricing", sa.Boolean(), nullable=False, server_default=sa.text("false")
        ),
        schema="app",
    )


def downgrade() -> None:
    op.drop_column("commodity_swaps", "common_pricing", schema="app")
    op.drop_constraint(
        "commodity_spot_prices_basis_object",
        "commodity_spot_prices",
        schema="app",
        type_="check",
    )
    op.drop_column("commodity_spot_prices", "basis", schema="app")
