"""option_sheets: listed-option quote sheets as a market-data entity

An option sheet is the engine's ``OptionQuoteSheet`` for one underlying on one
date (bid / ask per expiry x strike, calls and puts) plus its spot, the curve
the prices were computed on when known, and the quote filter the workbench
should prefill. Until now sheets lived only in the browser (pasted) or in the
package (example routes); this table makes them a saved, versioned, owner-
scoped entity like curves and vol surfaces.

Named-entity template (soft delete, partial unique on ``(owner_uid, name)``,
``updated_at`` trigger; enrolled in the ``app.entity_versions`` audit trail by
the repository: every version row snapshots the full sheet, up to a few MB).

Columns: the summary the list shows (``kind``, ``underlying_id``,
``as_of_date``, ``spot``, ``spot_from``, ``currency``, ``lines``,
``expiries``, ``strike_min``, ``strike_max``) is computed by the route from
the sheet on every write; ``provenance`` / ``rates`` / ``quote_filter`` are
JSONB; ``sheet`` is the converter body ``{as_of_date, spot, sheet}``.

``kind`` = synthetic | published | uploaded | pasted | edited | licensed_copy
(the last one is reserved: no route creates it and a public install never
holds one).

Revision ID: 0017_option_sheets
Revises: 0016_vol_surface_equity_kinds
Create Date: 2026-11-12
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0017_option_sheets"
down_revision: str | None = "0016_vol_surface_equity_kinds"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_TABLE = "option_sheets"
_KINDS = ("synthetic", "published", "uploaded", "pasted", "edited", "licensed_copy")


def upgrade() -> None:
    op.create_table(
        _TABLE,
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
        sa.Column("kind", sa.Text(), nullable=False),
        sa.Column("underlying_id", sa.Text(), nullable=False),
        sa.Column("as_of_date", sa.Date(), nullable=False),
        sa.Column("spot", sa.Float(precision=53), nullable=False),
        sa.Column("spot_from", sa.Text(), nullable=True),
        sa.Column("currency", sa.Text(), nullable=False, server_default=sa.text("'USD'")),
        sa.Column("lines", sa.Integer(), nullable=False),
        sa.Column("expiries", sa.Integer(), nullable=False),
        sa.Column("strike_min", sa.Float(precision=53), nullable=False),
        sa.Column("strike_max", sa.Float(precision=53), nullable=False),
        sa.Column(
            "provenance",
            postgresql.JSONB(astext_type=sa.Text()),
            nullable=False,
            server_default=sa.text("'{}'::jsonb"),
        ),
        sa.Column("rates", postgresql.JSONB(astext_type=sa.Text()), nullable=True),
        sa.Column("quote_filter", postgresql.JSONB(astext_type=sa.Text()), nullable=True),
        sa.Column("sheet", postgresql.JSONB(astext_type=sa.Text()), nullable=False),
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
        sa.CheckConstraint("length(trim(name)) > 0", name="option_sheets_name_nonempty"),
        sa.CheckConstraint(
            "kind IN (" + ", ".join(f"'{k}'" for k in _KINDS) + ")",
            name="option_sheets_kind_valid",
        ),
        sa.CheckConstraint("spot > 0", name="option_sheets_spot_positive"),
        sa.CheckConstraint("lines > 0", name="option_sheets_lines_positive"),
        sa.CheckConstraint("expiries > 0", name="option_sheets_expiries_positive"),
        sa.CheckConstraint(
            "jsonb_typeof(provenance) = 'object'", name="option_sheets_provenance_object"
        ),
        sa.CheckConstraint(
            "rates IS NULL OR jsonb_typeof(rates) = 'object'", name="option_sheets_rates_object"
        ),
        sa.CheckConstraint(
            "quote_filter IS NULL OR jsonb_typeof(quote_filter) = 'object'",
            name="option_sheets_quote_filter_object",
        ),
        sa.CheckConstraint("jsonb_typeof(sheet) = 'object'", name="option_sheets_sheet_object"),
        schema="app",
    )
    op.create_index(f"ix_{_TABLE}_owner_uid", _TABLE, ["owner_uid"], schema="app")
    op.create_index(
        f"uq_{_TABLE}_owner_name_active",
        _TABLE,
        ["owner_uid", "name"],
        unique=True,
        schema="app",
        postgresql_where=sa.text("deleted_at IS NULL"),
    )
    op.execute(
        f"""
        CREATE TRIGGER {_TABLE}_set_updated_at
          BEFORE UPDATE ON app.{_TABLE}
          FOR EACH ROW EXECUTE FUNCTION app.set_updated_at();
        """  # noqa: S608 -- fixed table name
    )


def downgrade() -> None:
    op.execute(f"DELETE FROM app.entity_versions WHERE entity_type = '{_TABLE}'")  # noqa: S608
    op.execute(f"DROP TRIGGER IF EXISTS {_TABLE}_set_updated_at ON app.{_TABLE}")
    op.drop_index(f"uq_{_TABLE}_owner_name_active", table_name=_TABLE, schema="app")
    op.drop_index(f"ix_{_TABLE}_owner_uid", table_name=_TABLE, schema="app")
    op.drop_table(_TABLE, schema="app")
