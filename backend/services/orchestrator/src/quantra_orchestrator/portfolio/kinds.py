"""The product kinds a position can hold and the market-object kinds a snapshot pins.

Both maps are the single place that ties a contract token (``swaps_ir``,
``curve``, ...) to its table spec (and, for products, its API path).
"""

from __future__ import annotations

from typing import Final, Literal

from quantra_orchestrator.data.repository import EntitySpec
from quantra_orchestrator.data.specs import (
    BONDS_FIXED_SPEC,
    BONDS_FLOATING_SPEC,
    CDS_SPEC,
    COMMODITY_CURVES_SPEC,
    COMMODITY_SPOT_PRICES_SPEC,
    COMMODITY_SWAPS_SPEC,
    CREDIT_CURVES_SPEC,
    CURVE_SETS_SPEC,
    CURVES_SPEC,
    EQUITY_OPTIONS_SPEC,
    FX_FORWARDS_SPEC,
    FX_SPOTS_SPEC,
    INDICES_SPEC,
    SWAPS_INFLATION_SPEC,
    SWAPS_IR_SPEC,
    SWAPTION_MODELS_SPEC,
    SWAPTIONS_SPEC,
    VOL_SURFACES_SPEC,
)

ProductKind = Literal[
    "swaps_ir",
    "swaptions",
    "bonds_fixed",
    "bonds_floating",
    "cds",
    "equity_options",
    "swaps_inflation",
    "fx_forwards",
    "commodity_swaps",
]

# product kind -> (table spec, data API path). The kind IS the table name.
PRODUCT_KINDS: Final[dict[str, tuple[EntitySpec, str]]] = {
    "swaps_ir": (SWAPS_IR_SPEC, "/v1/swaps/ir"),
    "swaptions": (SWAPTIONS_SPEC, "/v1/swaptions"),
    "bonds_fixed": (BONDS_FIXED_SPEC, "/v1/bonds/fixed"),
    "bonds_floating": (BONDS_FLOATING_SPEC, "/v1/bonds/floating"),
    "cds": (CDS_SPEC, "/v1/cds"),
    "equity_options": (EQUITY_OPTIONS_SPEC, "/v1/equity-options"),
    "swaps_inflation": (SWAPS_INFLATION_SPEC, "/v1/swaps/inflation"),
    "fx_forwards": (FX_FORWARDS_SPEC, "/v1/fx-forwards"),
    "commodity_swaps": (COMMODITY_SWAPS_SPEC, "/v1/commodity-swaps"),
}

ItemKind = Literal[
    "curve",
    "curve_set",
    "vol_surface",
    "credit_curve",
    "index",
    "swaption_model",
    "commodity_curve",
    "commodity_spot_price",
    "fx_spot",
]

# snapshot item kind -> table spec. Order = the order ``scope: "all"`` lists them.
ITEM_KINDS: Final[dict[str, EntitySpec]] = {
    "curve_set": CURVE_SETS_SPEC,
    "curve": CURVES_SPEC,
    "index": INDICES_SPEC,
    "vol_surface": VOL_SURFACES_SPEC,
    "swaption_model": SWAPTION_MODELS_SPEC,
    "credit_curve": CREDIT_CURVES_SPEC,
    "fx_spot": FX_SPOTS_SPEC,
    "commodity_curve": COMMODITY_CURVES_SPEC,
    "commodity_spot_price": COMMODITY_SPOT_PRICES_SPEC,
}

ITEM_KIND_BY_TABLE: Final[dict[str, str]] = {spec.table: kind for kind, spec in ITEM_KINDS.items()}

__all__ = [
    "ITEM_KINDS",
    "ITEM_KIND_BY_TABLE",
    "PRODUCT_KINDS",
    "ItemKind",
    "ProductKind",
]
