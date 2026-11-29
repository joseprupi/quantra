"""One table of error types shared by the eight pricing routes.

Every pricing error carries two tokens:

* ``code``: the stable code clients already branch on. Older codes carry the
  product in their name (``swap_ir_not_found``, ``cds_quote_resolution_failed``);
  they are kept unchanged.
* ``error_type``: the product-neutral type from this table. The same condition
  has the same ``error_type`` (and the same HTTP status) on every route, so a
  client can handle "a quote could not be resolved" once for all products.

Codes that are already product-neutral (``pricing_as_of_mismatch``,
``engine_timeout``, ...) are their own type. ``docs/api-errors.md`` lists the
table for API users.
"""

from __future__ import annotations

from typing import Final

# error_type -> (HTTP status, product-specific codes that are aliases of it)
_TYPES: Final[dict[str, tuple[int, tuple[str, ...]]]] = {
    "trade_not_found": (
        404,
        (
            "swap_ir_not_found",
            "swaption_not_found",
            "bond_fixed_not_found",
            "bond_floating_not_found",
            "cds_not_found",
            "equity_option_not_found",
            "swap_inflation_not_found",
            "fx_forward_not_found",
            "commodity_swap_not_found",
        ),
    ),
    "curve_set_not_found": (404, ("swap_ir_curve_set_not_found", "swaption_curve_set_not_found")),
    "curve_not_found": (
        404,
        (
            "bond_discount_curve_not_found",
            "bond_projection_curve_not_found",
            "cds_discount_curve_not_found",
            "cds_credit_curve_not_found",
            "equity_option_discount_curve_not_found",
            "swap_inflation_nominal_curve_not_found",
            "swap_inflation_inflation_curve_not_found",
            "commodity_curve_not_found",
            "commodity_spot_price_not_found",
            "commodity_discount_curve_not_found",
        ),
    ),
    "index_not_found": (
        404,
        ("bond_index_not_found", "swaption_index_not_found", "swap_inflation_index_not_found"),
    ),
    "vol_surface_not_found": (
        404,
        ("swaption_vol_surface_not_found", "equity_option_vol_surface_not_found"),
    ),
    "model_not_found": (404, ("swaption_model_not_found",)),
    "snapshot_not_found": (
        404,
        (
            "swap_ir_snapshot_not_found",
            "swaption_snapshot_not_found",
            "bond_snapshot_not_found",
            "cds_snapshot_not_found",
            "equity_option_snapshot_not_found",
            "swap_inflation_snapshot_not_found",
            "fx_forward_snapshot_not_found",
        ),
    ),
    "curve_resolution_failed": (
        422,
        (
            "swap_ir_curve_resolution_failed",
            "swaption_curve_resolution_failed",
            "bond_curve_resolution_failed",
            "cds_curve_resolution_failed",
            "cds_credit_curve_resolution_failed",
            "equity_option_curve_resolution_failed",
            "swap_inflation_curve_resolution_failed",
            "fx_forward_curve_resolution_failed",
            "commodity_curve_resolution_failed",
        ),
    ),
    "index_resolution_failed": (
        422,
        (
            "swaption_index_resolution_failed",
            "swap_inflation_index_resolution_failed",
            "fx_forward_index_resolution_failed",
        ),
    ),
    "vol_surface_resolution_failed": (
        422,
        (
            "swaption_surface_resolution_failed",
            "equity_option_surface_resolution_failed",
            "equity_option_vol_surface_wrong_kind",
        ),
    ),
    "spot_resolution_failed": (
        422,
        ("equity_option_spot_resolution_failed", "fx_forward_fx_spot_resolution_failed"),
    ),
    "quote_resolution_failed": (
        422,
        (
            "swap_ir_quote_resolution_failed",
            "swaption_quote_resolution_failed",
            "bond_quote_resolution_failed",
            "cds_quote_resolution_failed",
            "equity_option_quote_resolution_failed",
            "swap_inflation_quote_resolution_failed",
            "fx_forward_quote_resolution_failed",
            "commodity_quote_resolution_failed",
        ),
    ),
    "missing_trade_fields": (
        422,
        (
            "swap_ir_missing_trade_fields",
            "swaption_missing_trade_fields",
            "bond_missing_trade_fields",
            "cds_missing_trade_fields",
            "equity_option_missing_trade_fields",
            "swap_inflation_missing_trade_fields",
            "fx_forward_missing_trade_fields",
        ),
    ),
    "invalid_request": (
        422,
        (
            "swaption_invalid_request",
            "equity_option_invalid_request",
            "swap_inflation_invalid_request",
            "commodity_invalid_request",
        ),
    ),
    # Commodities: a refused curve build (the engine's 400 / 404, details parsed)
    # and a currency label that does not match the discount curve's.
    "commodity_curve_build_refused": (422, ()),
    "commodity_curve_build_not_found": (404, ()),
    "commodity_currency_mismatch": (422, ()),
    # Product-neutral codes: their own type.
    "invalid_trade_field": (422, ()),
    "invalid_market_input": (422, ()),
    "pricing_as_of_mismatch": (422, ()),
    # Pricing with ``market_snapshot_id`` (docs/portfolio.md).
    "snapshot_missing_item": (422, ()),
    "market_snapshot_not_found": (404, ()),
    "market_snapshot_not_frozen": (409, ()),
    "market_snapshot_conflict": (422, ()),
    "pricing_as_of_before_curve_date": (422, ()),
    "missing_required_fixing": (422, ()),
    # An index's ``fixings_source`` is malformed or its series is not stored as rates.
    "fixings_source_invalid": (422, ()),
    "engine_pricing_failed": (422, ()),
    # A swap the engine refuses (engine 0.17.0-commodities.4 details) is an engine
    # refusal of the request.
    "engine_invalid_request": (422, ("commodity_swap_refused",)),
    "quote_not_found": (404, ()),
    "md_unreachable": (502, ()),
    "md_upstream_error": (502, ()),
    "md_client_unavailable": (503, ()),
    "engine_unreachable": (502, ()),
    "engine_upstream_error": (502, ()),
    "engine_unavailable": (502, ()),
    "engine_client_unavailable": (503, ()),
    "engine_timeout": (504, ()),
    "engine_overloaded": (503, ()),
}

ERROR_TYPE_STATUS: Final[dict[str, int]] = {name: entry[0] for name, entry in _TYPES.items()}

ERROR_TYPE_BY_CODE: Final[dict[str, str]] = {
    **{name: name for name in _TYPES},
    **{alias: name for name, (_, aliases) in _TYPES.items() for alias in aliases},
}


def error_type_for(code: str) -> str | None:
    """The shared error type of a pricing ``code``; ``None`` if the code is not a pricing code."""

    return ERROR_TYPE_BY_CODE.get(code)


__all__ = ["ERROR_TYPE_BY_CODE", "ERROR_TYPE_STATUS", "error_type_for"]
