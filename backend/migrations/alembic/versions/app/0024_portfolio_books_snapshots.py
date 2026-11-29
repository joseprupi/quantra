"""portfolio: books, positions, market snapshots

Portfolio P1 (``docs/portfolio.md``). Three entities on the named-entity
template (owner scope, soft delete, ``updated_at`` trigger, enrolled in the
``app.entity_versions`` audit trail by the repository) and two child tables:

* ``books``: a tree of books (``parent_book_id`` references another book of
  the same owner), a reporting ``currency`` (ISO code) and a description.
  Names are unique per owner among live books.
* ``positions``: one trade held in one book: ``product_kind`` (the product
  table the trade lives in), ``trade_id``, a signed ``quantity`` (default 1),
  an optional ``external_id`` and ``note``. A trade is held at most once per
  book (partial unique on ``(book_id, product_kind, trade_id)`` among live
  positions). No name column.
* ``market_snapshots``: a named, frozen set of market inputs for one
  ``as_of``: ``status`` (``building`` while the snapshot is written,
  ``frozen`` after), ``source`` (``manual`` or ``auto_eod``; one live
  ``auto_eod`` snapshot per owner and date), ``frozen_at``, ``note`` and
  ``unresolved_quotes`` (the quote ids the items reference that market data
  could not resolve at ``as_of``) and ``warnings`` (items dated after
  ``as_of``: kept, flagged).
* ``market_snapshot_items``: the market objects a snapshot pins, each at one
  audit-trail version (``kind``, ``entity_id``, ``version``, ``name`` at that
  version). The pinned content is read from ``app.entity_versions``.
* ``market_snapshot_quotes``: the market-data values resolved for the items
  (``canonical_id``, ``as_of``, ``value``, ``source``).

``pricing_history`` gains ``market_snapshot_id`` (soft reference, NULL for a
price against the live catalog).

Revision ID: 0024_portfolio
Revises: 0023_commodities_4
Create Date: 2026-11-20
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0024_portfolio"
down_revision: str | None = "0023_commodities_4"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_PRODUCT_KINDS = (
    "'swaps_ir', 'swaptions', 'bonds_fixed', 'bonds_floating', 'cds', "
    "'equity_options', 'swaps_inflation', 'fx_forwards', 'commodity_swaps'"
)
_ITEM_KINDS = (
    "'curve', 'curve_set', 'vol_surface', 'credit_curve', 'index', 'swaption_model', "
    "'commodity_curve', 'commodity_spot_price', 'fx_spot'"
)


def _id() -> sa.Column[sa.types.TypeEngine[object]]:
    return sa.Column(
        "id",
        postgresql.UUID(as_uuid=True),
        primary_key=True,
        server_default=sa.text("public.gen_random_uuid()"),
    )


def _owner() -> sa.Column[sa.types.TypeEngine[object]]:
    return sa.Column(
        "owner_uid",
        sa.Text(),
        sa.ForeignKey("app.users.uid", ondelete="RESTRICT"),
        nullable=False,
    )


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


def _updated_at_trigger(table: str) -> None:
    op.execute(
        f"""
        CREATE TRIGGER {table}_set_updated_at
          BEFORE UPDATE ON app.{table}
          FOR EACH ROW EXECUTE FUNCTION app.set_updated_at();
        """  # noqa: S608 -- table name is from a fixed allow-list in this file
    )


def _named_indexes(table: str) -> None:
    op.create_index(f"ix_{table}_owner_uid", table, ["owner_uid"], schema="app")
    op.create_index(
        f"uq_{table}_owner_name_active",
        table,
        ["owner_uid", "name"],
        unique=True,
        schema="app",
        postgresql_where=sa.text("deleted_at IS NULL"),
    )


def upgrade() -> None:
    # books -------------------------------------------------------------------
    op.create_table(
        "books",
        _id(),
        _owner(),
        sa.Column("name", sa.Text(), nullable=False),
        sa.Column(
            "parent_book_id",
            postgresql.UUID(as_uuid=True),
            sa.ForeignKey("app.books.id", ondelete="CASCADE"),
            nullable=True,
        ),
        sa.Column("currency", sa.Text(), nullable=False),
        sa.Column("description", sa.Text(), nullable=True),
        *_ts_columns(),
        sa.CheckConstraint("length(trim(name)) > 0", name="books_name_nonempty"),
        sa.CheckConstraint("currency ~ '^[A-Z]{3}$'", name="books_currency_iso"),
        sa.CheckConstraint(
            "parent_book_id IS NULL OR parent_book_id <> id", name="books_not_own_parent"
        ),
        schema="app",
    )
    _named_indexes("books")
    op.create_index("ix_books_parent_book_id", "books", ["parent_book_id"], schema="app")
    _updated_at_trigger("books")

    # positions ---------------------------------------------------------------
    op.create_table(
        "positions",
        _id(),
        _owner(),
        sa.Column(
            "book_id",
            postgresql.UUID(as_uuid=True),
            sa.ForeignKey("app.books.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("product_kind", sa.Text(), nullable=False),
        sa.Column("trade_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column(
            "quantity",
            sa.Double(),
            nullable=False,
            server_default=sa.text("1"),
        ),
        sa.Column("external_id", sa.Text(), nullable=True),
        sa.Column("note", sa.Text(), nullable=True),
        *_ts_columns(),
        sa.CheckConstraint(f"product_kind IN ({_PRODUCT_KINDS})", name="positions_product_kind_valid"),
        sa.CheckConstraint(
            "quantity NOT IN ('NaN', 'Infinity', '-Infinity')",
            name="positions_quantity_finite",
        ),
        schema="app",
    )
    op.create_index("ix_positions_owner_uid", "positions", ["owner_uid"], schema="app")
    op.create_index("ix_positions_book_id", "positions", ["book_id"], schema="app")
    op.create_index(
        "ix_positions_trade", "positions", ["product_kind", "trade_id"], schema="app"
    )
    op.create_index(
        "uq_positions_book_trade_active",
        "positions",
        ["book_id", "product_kind", "trade_id"],
        unique=True,
        schema="app",
        postgresql_where=sa.text("deleted_at IS NULL"),
    )
    _updated_at_trigger("positions")

    # market snapshots --------------------------------------------------------
    op.create_table(
        "market_snapshots",
        _id(),
        _owner(),
        sa.Column("name", sa.Text(), nullable=False),
        sa.Column("as_of", sa.Date(), nullable=False),
        sa.Column("status", sa.Text(), nullable=False, server_default=sa.text("'building'")),
        sa.Column("source", sa.Text(), nullable=False, server_default=sa.text("'manual'")),
        sa.Column("frozen_at", sa.TIMESTAMP(timezone=True), nullable=True),
        sa.Column("note", sa.Text(), nullable=True),
        sa.Column(
            "unresolved_quotes",
            postgresql.JSONB(astext_type=sa.Text()),
            nullable=False,
            server_default=sa.text("'[]'::jsonb"),
        ),
        sa.Column(
            "warnings",
            postgresql.JSONB(astext_type=sa.Text()),
            nullable=False,
            server_default=sa.text("'[]'::jsonb"),
        ),
        *_ts_columns(),
        sa.CheckConstraint("length(trim(name)) > 0", name="market_snapshots_name_nonempty"),
        sa.CheckConstraint(
            "status IN ('building', 'frozen')", name="market_snapshots_status_valid"
        ),
        sa.CheckConstraint(
            "source IN ('manual', 'auto_eod')", name="market_snapshots_source_valid"
        ),
        sa.CheckConstraint(
            "jsonb_typeof(unresolved_quotes) = 'array'",
            name="market_snapshots_unresolved_quotes_array",
        ),
        schema="app",
    )
    _named_indexes("market_snapshots")
    op.create_index(
        "uq_market_snapshots_owner_eod_active",
        "market_snapshots",
        ["owner_uid", "as_of"],
        unique=True,
        schema="app",
        postgresql_where=sa.text("source = 'auto_eod' AND deleted_at IS NULL"),
    )
    _updated_at_trigger("market_snapshots")

    op.create_table(
        "market_snapshot_items",
        sa.Column(
            "snapshot_id",
            postgresql.UUID(as_uuid=True),
            sa.ForeignKey("app.market_snapshots.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("kind", sa.Text(), nullable=False),
        sa.Column("entity_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("version", sa.Integer(), nullable=False),
        sa.Column("name", sa.Text(), nullable=True),
        sa.PrimaryKeyConstraint("snapshot_id", "kind", "entity_id", name="pk_market_snapshot_items"),
        sa.CheckConstraint(f"kind IN ({_ITEM_KINDS})", name="market_snapshot_items_kind_valid"),
        sa.CheckConstraint("version >= 1", name="market_snapshot_items_version_positive"),
        schema="app",
    )

    op.create_table(
        "market_snapshot_quotes",
        sa.Column(
            "snapshot_id",
            postgresql.UUID(as_uuid=True),
            sa.ForeignKey("app.market_snapshots.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("canonical_id", sa.Text(), nullable=False),
        sa.Column("as_of", sa.Date(), nullable=False),
        sa.Column("value", sa.Double(), nullable=False),
        sa.Column("source", sa.Text(), nullable=True),
        sa.PrimaryKeyConstraint(
            "snapshot_id", "canonical_id", "as_of", name="pk_market_snapshot_quotes"
        ),
        schema="app",
    )

    # pricing history ---------------------------------------------------------
    op.add_column(
        "pricing_history",
        sa.Column("market_snapshot_id", postgresql.UUID(as_uuid=True), nullable=True),
        schema="app",
    )
    op.create_index(
        "ix_pricing_history_market_snapshot_id",
        "pricing_history",
        ["market_snapshot_id"],
        schema="app",
        postgresql_where=sa.text("market_snapshot_id IS NOT NULL"),
    )


def downgrade() -> None:
    op.drop_index(
        "ix_pricing_history_market_snapshot_id", table_name="pricing_history", schema="app"
    )
    op.drop_column("pricing_history", "market_snapshot_id", schema="app")
    op.drop_table("market_snapshot_quotes", schema="app")
    op.drop_table("market_snapshot_items", schema="app")
    for table in ("market_snapshots", "positions", "books"):
        op.execute(f"DROP TRIGGER IF EXISTS {table}_set_updated_at ON app.{table}")
        op.drop_table(table, schema="app")
