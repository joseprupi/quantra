"""commodities: commodity curves, commodity spot prices, commodity swaps

Engine 0.17 (preview) prices commodity swaps (``PriceCommoditySwap``) and
builds a futures contract's month prices from quotes
(``BuildCommodityCurves``). Three new ``app.*`` tables, all on the named-entity
template (soft delete, partial unique on ``(owner_uid, name)``, ``updated_at``
trigger; enrolled in the ``app.entity_versions`` audit trail by the
repository):

* ``commodity_curves``: one futures contract and today's quotes: ``contract``
  (engine ``CommodityContractSpec``: id, pricing calendar, own pricing
  holidays, months with last trade dates and optional prices, past fixings),
  ``average_quotes`` (average-price quotes; a multi-period quote names its
  discount curve by ``discount_curve_id``, an ``app.curves`` row), the build
  settings (``rule``, ``interpolation``, ``extrapolate_flat``), the date the
  quotes are for (``as_of_date``) and two labels: ``currency`` (required)
  and ``unit`` (free text). No conversion anywhere.
* ``commodity_spot_prices``: a spot price assessment: forward prices by date
  (``points``), past published prices (``fixings``), the pricing calendar and
  own holidays, ``interpolation`` and ``extrapolate_flat``, ``as_of_date`` and
  the same two labels.
* ``commodity_swaps``: one row per trade: ``leg1`` and ``leg2`` (engine
  ``CommoditySwapLeg`` with the market references as entity ids).

``pricing_history.product_kind`` CHECK gains ``'commodity_swaps'``.

Revision ID: 0021_commodities
Revises: 0020_managed_entities
Create Date: 2026-11-17
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0021_commodities"
down_revision: str | None = "0020_managed_entities"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_PRODUCT_KINDS_OLD = (
    "'swaps_ir', 'swaps_inflation', 'swaptions', "
    "'bonds_fixed', 'bonds_floating', 'cds', 'equity_options', 'fx_forwards'"
)
_PRODUCT_KINDS_NEW = _PRODUCT_KINDS_OLD + ", 'commodity_swaps'"


def _base_columns() -> list[sa.Column[sa.types.TypeEngine[object]]]:
    return [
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
        sa.Column("name", sa.Text(), nullable=False),
    ]


def _ts_columns() -> list[sa.Column[sa.types.TypeEngine[object]]]:
    return [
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
        sa.Column("deleted_at", sa.TIMESTAMP(timezone=True), nullable=True),
    ]


def _jsonb(name: str, default: str) -> sa.Column[sa.types.TypeEngine[object]]:
    return sa.Column(
        name,
        postgresql.JSONB(astext_type=sa.Text()),
        nullable=False,
        server_default=sa.text(f"'{default}'::jsonb"),
    )


def _named_entity_indexes(table: str) -> None:
    op.create_index(f"ix_{table}_owner_uid", table, ["owner_uid"], schema="app")
    op.create_index(
        f"uq_{table}_owner_name_active",
        table,
        ["owner_uid", "name"],
        unique=True,
        schema="app",
        postgresql_where=sa.text("deleted_at IS NULL"),
    )
    op.execute(
        f"""
        CREATE TRIGGER {table}_set_updated_at
          BEFORE UPDATE ON app.{table}
          FOR EACH ROW EXECUTE FUNCTION app.set_updated_at();
        """  # noqa: S608 -- table name is from a fixed allow-list in this file
    )


def _drop_named_entity(table: str) -> None:
    op.execute(f"DROP TRIGGER IF EXISTS {table}_set_updated_at ON app.{table}")
    op.drop_index(f"uq_{table}_owner_name_active", table_name=table, schema="app")
    op.drop_index(f"ix_{table}_owner_uid", table_name=table, schema="app")
    op.drop_table(table, schema="app")


def upgrade() -> None:
    op.create_table(
        "commodity_curves",
        *_base_columns(),
        sa.Column("currency", sa.Text(), nullable=False),
        sa.Column("unit", sa.Text(), nullable=True),
        sa.Column("as_of_date", sa.Date(), nullable=False),
        sa.Column("rule", sa.Text(), nullable=True),
        sa.Column("interpolation", sa.Text(), nullable=True),
        sa.Column(
            "extrapolate_flat", sa.Boolean(), nullable=False, server_default=sa.text("false")
        ),
        _jsonb("contract", "{}"),
        _jsonb("average_quotes", "[]"),
        *_ts_columns(),
        sa.CheckConstraint("length(trim(name)) > 0", name="commodity_curves_name_nonempty"),
        sa.CheckConstraint(
            "length(trim(currency)) > 0", name="commodity_curves_currency_nonempty"
        ),
        sa.CheckConstraint(
            "jsonb_typeof(contract) = 'object'", name="commodity_curves_contract_object"
        ),
        sa.CheckConstraint(
            "jsonb_typeof(average_quotes) = 'array'",
            name="commodity_curves_average_quotes_array",
        ),
        schema="app",
    )
    _named_entity_indexes("commodity_curves")

    op.create_table(
        "commodity_spot_prices",
        *_base_columns(),
        sa.Column("currency", sa.Text(), nullable=False),
        sa.Column("unit", sa.Text(), nullable=True),
        sa.Column("as_of_date", sa.Date(), nullable=False),
        sa.Column("pricing_calendar", sa.Text(), nullable=False),
        sa.Column("interpolation", sa.Text(), nullable=False),
        sa.Column(
            "extrapolate_flat", sa.Boolean(), nullable=False, server_default=sa.text("false")
        ),
        _jsonb("pricing_holidays", "[]"),
        _jsonb("points", "[]"),
        _jsonb("fixings", "[]"),
        *_ts_columns(),
        sa.CheckConstraint("length(trim(name)) > 0", name="commodity_spot_prices_name_nonempty"),
        sa.CheckConstraint(
            "length(trim(currency)) > 0", name="commodity_spot_prices_currency_nonempty"
        ),
        sa.CheckConstraint(
            "jsonb_typeof(points) = 'array'", name="commodity_spot_prices_points_array"
        ),
        sa.CheckConstraint(
            "jsonb_typeof(fixings) = 'array'", name="commodity_spot_prices_fixings_array"
        ),
        sa.CheckConstraint(
            "jsonb_typeof(pricing_holidays) = 'array'",
            name="commodity_spot_prices_pricing_holidays_array",
        ),
        schema="app",
    )
    _named_entity_indexes("commodity_spot_prices")

    op.create_table(
        "commodity_swaps",
        *_base_columns(),
        _jsonb("leg1", "{}"),
        _jsonb("leg2", "{}"),
        *_ts_columns(),
        sa.CheckConstraint("length(trim(name)) > 0", name="commodity_swaps_name_nonempty"),
        sa.CheckConstraint("jsonb_typeof(leg1) = 'object'", name="commodity_swaps_leg1_object"),
        sa.CheckConstraint("jsonb_typeof(leg2) = 'object'", name="commodity_swaps_leg2_object"),
        schema="app",
    )
    _named_entity_indexes("commodity_swaps")

    op.drop_constraint(
        "pricing_history_product_kind_valid", "pricing_history", schema="app", type_="check"
    )
    op.create_check_constraint(
        "pricing_history_product_kind_valid",
        "pricing_history",
        f"product_kind IN ({_PRODUCT_KINDS_NEW})",
        schema="app",
    )


def downgrade() -> None:
    op.execute("DELETE FROM app.pricing_history WHERE product_kind = 'commodity_swaps'")
    op.drop_constraint(
        "pricing_history_product_kind_valid", "pricing_history", schema="app", type_="check"
    )
    op.create_check_constraint(
        "pricing_history_product_kind_valid",
        "pricing_history",
        f"product_kind IN ({_PRODUCT_KINDS_OLD})",
        schema="app",
    )
    _drop_named_entity("commodity_swaps")
    _drop_named_entity("commodity_spot_prices")
    _drop_named_entity("commodity_curves")
