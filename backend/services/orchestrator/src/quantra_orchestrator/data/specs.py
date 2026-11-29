"""``EntitySpec`` instances + URL-path metadata for every ``app.*`` entity.

Centralising the specs here keeps the layout authority in one place;
per-entity routers in ``quantra_orchestrator.api.data`` only need to
import the spec + Pydantic schemas and call the router factory.

The spec set captured here matches the migration layout:

* Named entities with the standard template (soft delete, partial
  unique on ``(owner_uid, name)``): see :data:`NAMED_ENTITY_SPECS`
  (reference data, FX spots, option sheets, snapshots, vol surfaces,
  swaption models and the eight product tables).
* Immutable view:
    pricing_history.
"""

from __future__ import annotations

from quantra_orchestrator.data.repository import EntitySpec

# The trade summary the database keeps on every product table (0025: a trigger
# writes them from the trade; see ``docs/portfolio.md``, "Trade lists").
TRADE_SUMMARY_COLUMNS: tuple[str, ...] = (
    "display_name",
    "trade_ref",
    "external_id",
    "counterparty",
    "currency",
    "notional",
    "start_date",
    "maturity_date",
    "trade_date",
    "summary_line",
)

# ---------------------------------------------------------------------------
# Reference data (0003_curves_and_indices)
# ---------------------------------------------------------------------------

INDICES_SPEC: EntitySpec = EntitySpec(
    entity="index",
    table="indices",
    scalar_columns=("name", "kind", "currency", "calendar", "day_counter"),
    jsonb_columns=("body",),
)

CURVES_SPEC: EntitySpec = EntitySpec(
    entity="curve",
    table="curves",
    scalar_columns=(
        "name",
        "currency",
        "day_counter",
        "helper_kind",
        "reference_date",
    ),
    jsonb_columns=("points", "body"),
)

CURVE_SETS_SPEC: EntitySpec = EntitySpec(
    entity="curve_set",
    table="curve_sets",
    scalar_columns=("name", "currency"),
    jsonb_columns=("body",),
)

CREDIT_CURVES_SPEC: EntitySpec = EntitySpec(
    entity="credit_curve",
    table="credit_curves",
    scalar_columns=(
        "name",
        "reference_entity",
        "currency",
        "seniority",
        "source",
        "recovery_rate",
    ),
    jsonb_columns=("body",),
)

# FX spot market data (0015_fx_spots_and_fx_forwards): the orchestrator-side
# engine ``FxSpotSpec`` — pair, inline ``rate`` XOR MD ``quote_id``, spot lag,
# joint settlement calendars (JSONB array), business-day convention.
FX_SPOTS_SPEC: EntitySpec = EntitySpec(
    entity="fx_spot",
    table="fx_spots",
    scalar_columns=(
        "name",
        "base_currency",
        "quote_currency",
        "rate",
        "quote_id",
        "spot_days",
        "business_day_convention",
    ),
    jsonb_columns=("settlement_calendars", "body"),
)

# Listed-option quote sheets (0017_option_sheets, 0018 curve refs): the engine
# ``OptionQuoteSheet`` + spot + its summary columns (computed from the sheet by
# the route on every write). Served by ``api/option_sheets.py`` (custom router:
# the list leaves ``sheet`` out, create parses / generates the sheet); the
# generic repository does the SQL and the audit trail.
OPTION_SHEETS_SPEC: EntitySpec = EntitySpec(
    entity="option_sheet",
    table="option_sheets",
    scalar_columns=(
        "name",
        "kind",
        "underlying_id",
        "as_of_date",
        "spot",
        "spot_from",
        "currency",
        "lines",
        "expiries",
        "strike_min",
        "strike_max",
        # 0018: the curves the sheet is read with (refs to app.curves; the
        # route checks they exist on every write).
        "discount_curve_id",
        "dividend_curve_id",
    ),
    jsonb_columns=("provenance", "quote_filter", "sheet"),
    # The sheet and what is computed from it never change after create (an
    # edit is a NEW sheet, kind ``edited``); PATCH touches name / provenance /
    # quote_filter / the two curve refs only.
    immutable_after_create=(
        "kind",
        "underlying_id",
        "as_of_date",
        "spot",
        "spot_from",
        "currency",
        "lines",
        "expiries",
        "strike_min",
        "strike_max",
        "sheet",
    ),
    # Versions after the first refer to version 1 for the (immutable) sheet
    # instead of storing another multi-megabyte copy.
    compact_immutable_snapshots=True,
)

# Commodities (0021_commodities): a futures contract with today's quotes and
# the build settings (built on request by ``POST /v1/commodity-curves/build``
# and by the commodity swap pricing route), a spot price assessment, and the
# commodity swap trade (one row per trade, legs reference the two above and an
# ``app.curves`` discount curve by id). 0022 adds ``basis`` (a curve priced as a
# basis to another stored commodity curve) and spot ``average_quotes`` + ``rule``
# (a spot price built from average-price quotes).
COMMODITY_CURVES_SPEC: EntitySpec = EntitySpec(
    entity="commodity_curve",
    table="commodity_curves",
    scalar_columns=(
        "name",
        "currency",
        "unit",
        "as_of_date",
        "rule",
        "interpolation",
        "extrapolate_flat",
    ),
    jsonb_columns=("contract", "average_quotes", "basis"),
)

COMMODITY_SPOT_PRICES_SPEC: EntitySpec = EntitySpec(
    entity="commodity_spot_price",
    table="commodity_spot_prices",
    scalar_columns=(
        "name",
        "currency",
        "unit",
        "as_of_date",
        "pricing_calendar",
        "interpolation",
        "extrapolate_flat",
        "rule",
    ),
    jsonb_columns=("pricing_holidays", "points", "fixings", "average_quotes", "basis"),
)

COMMODITY_SWAPS_SPEC: EntitySpec = EntitySpec(
    entity="commodity_swap",
    table="commodity_swaps",
    scalar_columns=("name", "common_pricing"),
    jsonb_columns=("leg1", "leg2", "trade_info"),
    computed_columns=TRADE_SUMMARY_COLUMNS,
    column_defaults=(("trade_info", {}),),
    trade_kind="commodity_swaps",
)

# ---------------------------------------------------------------------------
# User-owned market data (0004_snapshots_and_quote_book)
# ---------------------------------------------------------------------------

SNAPSHOTS_SPEC: EntitySpec = EntitySpec(
    entity="snapshot",
    table="snapshots",
    scalar_columns=("name", "as_of", "description"),
    jsonb_columns=("content",),
)

# The legacy `app.quote_book` singleton table still exists in the
# migration history but is no longer exposed over the API (the feature
# was write-only; nothing read it back). `quotes_saved` (static
# single-value quotes, `/v1/quotes`) was dropped earlier — see migration
# 0012_drop_quotes_saved.

# ---------------------------------------------------------------------------
# Vol surfaces + short-rate models (0005_vol_surfaces_and_models)
# ---------------------------------------------------------------------------

VOL_SURFACES_SPEC: EntitySpec = EntitySpec(
    entity="vol_surface",
    table="vol_surfaces",
    scalar_columns=("name", "kind"),
    jsonb_columns=("payload",),
)

SWAPTION_MODELS_SPEC: EntitySpec = EntitySpec(
    entity="swaption_model",
    table="swaption_models",
    scalar_columns=("name", "kind"),
    jsonb_columns=("payload",),
)

# ---------------------------------------------------------------------------
# Product tables (0006_products)
# ---------------------------------------------------------------------------


def _product_spec(entity: str, table: str) -> EntitySpec:
    """The eight request-based product tables share the (name, request) layout.

    They also carry portal "Save" wrapper rows alongside their
    by-reference save-graph rows in the same table, so they opt into the
    wrapper→graph delete cascade (``wrapper_graph_cascade``). ``trade_info``
    holds the booking identifiers; the summary columns are trigger-written.
    """

    return EntitySpec(
        entity=entity,
        table=table,
        scalar_columns=("name",),
        jsonb_columns=("request", "trade_info"),
        wrapper_graph_cascade=True,
        computed_columns=TRADE_SUMMARY_COLUMNS,
        column_defaults=(("trade_info", {}),),
        trade_kind=table,
    )


SWAPS_IR_SPEC: EntitySpec = _product_spec("swap_ir", "swaps_ir")
SWAPS_INFLATION_SPEC: EntitySpec = _product_spec("swap_inflation", "swaps_inflation")
SWAPTIONS_SPEC: EntitySpec = _product_spec("swaption", "swaptions")
BONDS_FIXED_SPEC: EntitySpec = _product_spec("bond_fixed", "bonds_fixed")
BONDS_FLOATING_SPEC: EntitySpec = _product_spec("bond_floating", "bonds_floating")
CDS_SPEC: EntitySpec = _product_spec("cds", "cds")
EQUITY_OPTIONS_SPEC: EntitySpec = _product_spec("equity_option", "equity_options")
FX_FORWARDS_SPEC: EntitySpec = _product_spec("fx_forward", "fx_forwards")

# ---------------------------------------------------------------------------
# Portfolio (0024_portfolio): books, positions, market snapshots
# ---------------------------------------------------------------------------

# A tree of books: ``parent_book_id`` names another book of the same owner (the
# route refuses a cycle). Served by ``portfolio/api_books.py``.
BOOKS_SPEC: EntitySpec = EntitySpec(
    entity="book",
    table="books",
    scalar_columns=("name", "parent_book_id", "currency", "description", "eod"),
    column_defaults=(("eod", False),),
)

# One trade held in one book. No name column: the business key is
# ``(book_id, product_kind, trade_id)`` among live positions (the route turns a
# duplicate into 409 ``position_exists``). ``book_id`` / ``trade_id`` make a
# book's and a trade's positions show up in their ``/dependents``.
POSITIONS_SPEC: EntitySpec = EntitySpec(
    entity="position",
    table="positions",
    scalar_columns=(
        "book_id",
        "product_kind",
        "trade_id",
        "quantity",
        "external_id",
        "note",
    ),
    name_column=None,
    immutable_after_create=("book_id", "product_kind", "trade_id"),
)

# A frozen set of market objects (pinned versions, child table
# ``market_snapshot_items``) and the market-data values resolved for them
# (``market_snapshot_quotes``). Served by ``portfolio/api_snapshots.py``; a
# frozen snapshot only changes ``name`` / ``note`` (and ``:refreeze``).
MARKET_SNAPSHOTS_SPEC: EntitySpec = EntitySpec(
    entity="market_snapshot",
    table="market_snapshots",
    scalar_columns=("name", "as_of", "status", "source", "frozen_at", "note"),
    jsonb_columns=("unresolved_quotes", "warnings"),
    immutable_after_create=("as_of", "source"),
)

# ---------------------------------------------------------------------------
# Pricing history (0007 — immutable view)
# ---------------------------------------------------------------------------

PRICING_HISTORY_SPEC: EntitySpec = EntitySpec(
    entity="pricing_history",
    table="pricing_history",
    scalar_columns=(
        "product_kind",
        "product_id",
        "as_of",
        "trade_entity_type",
        "trade_entity_id",
        "trade_version",
        "market_snapshot_id",
        "run_id",
    ),
    jsonb_columns=("request", "response"),
    has_soft_delete=False,
    has_updated_at=False,
    name_column=None,
    unique_constraint=None,
    # Immutable by construction (append-only writes via the pricing
    # flow); it IS the other audit surface, not a versioned entity.
    versioned=False,
)


# ---------------------------------------------------------------------------
# Aggregation — useful for tests / sanity checks
# ---------------------------------------------------------------------------

NAMED_ENTITY_SPECS: tuple[EntitySpec, ...] = (
    INDICES_SPEC,
    CURVES_SPEC,
    CURVE_SETS_SPEC,
    CREDIT_CURVES_SPEC,
    FX_SPOTS_SPEC,
    OPTION_SHEETS_SPEC,
    SNAPSHOTS_SPEC,
    VOL_SURFACES_SPEC,
    SWAPTION_MODELS_SPEC,
    SWAPS_IR_SPEC,
    SWAPS_INFLATION_SPEC,
    SWAPTIONS_SPEC,
    BONDS_FIXED_SPEC,
    BONDS_FLOATING_SPEC,
    CDS_SPEC,
    EQUITY_OPTIONS_SPEC,
    FX_FORWARDS_SPEC,
    COMMODITY_CURVES_SPEC,
    COMMODITY_SPOT_PRICES_SPEC,
    COMMODITY_SWAPS_SPEC,
    BOOKS_SPEC,
    POSITIONS_SPEC,
    MARKET_SNAPSHOTS_SPEC,
)
"""All entities that follow the standard named-entity template (soft delete + partial unique)."""


__all__ = [
    "BONDS_FIXED_SPEC",
    "BONDS_FLOATING_SPEC",
    "BOOKS_SPEC",
    "CDS_SPEC",
    "COMMODITY_CURVES_SPEC",
    "COMMODITY_SPOT_PRICES_SPEC",
    "COMMODITY_SWAPS_SPEC",
    "CREDIT_CURVES_SPEC",
    "CURVES_SPEC",
    "CURVE_SETS_SPEC",
    "EQUITY_OPTIONS_SPEC",
    "FX_FORWARDS_SPEC",
    "FX_SPOTS_SPEC",
    "INDICES_SPEC",
    "MARKET_SNAPSHOTS_SPEC",
    "NAMED_ENTITY_SPECS",
    "OPTION_SHEETS_SPEC",
    "POSITIONS_SPEC",
    "PRICING_HISTORY_SPEC",
    "SNAPSHOTS_SPEC",
    "SWAPS_INFLATION_SPEC",
    "SWAPS_IR_SPEC",
    "SWAPTIONS_SPEC",
    "SWAPTION_MODELS_SPEC",
    "TRADE_SUMMARY_COLUMNS",
    "VOL_SURFACES_SPEC",
]
