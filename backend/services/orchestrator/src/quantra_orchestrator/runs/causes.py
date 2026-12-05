"""The structured cause of a refused or failed result (``error.cause``).

A result's ``error`` holds the pricing route's code, its human message and
the route's ``details`` (each product and layer writes its own shape). The
portal needs the cause without parsing sentences: which market object, which
date, which quote or fixing, or the engine's own text. :func:`cause_of` reads
the known shapes into ONE shape::

    {"type": "market_object_dated", "object_kind": "commodity_curve",
     "object_name": "...", "date": "2026-11-13", "as_of": "2026-12-04"}

``type`` is always present; every other key only when known. ``type`` is one
of :data:`CAUSE_TYPES`. Additive: the error's ``code``, ``message`` and
``details`` stay as they are. Pure (no I/O): names of objects the details only
give by id are filled in by the API (:func:`missing_names`, :func:`with_names`).
"""

from __future__ import annotations

import re
from collections.abc import Iterable, Mapping, Sequence
from typing import Any, Final

#: Every ``cause.type``.
CAUSE_TYPES: Final[tuple[str, ...]] = (
    "market_object_dated",  # a dated market object is used at another date
    "market_object_missing",  # a market object could not be read (deleted, not in the snapshot)
    "quote_missing",  # a market-data quote has no value at the date
    "fixing_missing",  # a past index fixing the trade needs is missing
    "invalid_market_input",  # a market object holds a value the pricer cannot use
    "engine_refused",  # the pricing engine refused the trade or its market (its text)
    "engine_unavailable",  # the pricing engine did not answer
    "timed_out",  # the engine request ran past the run's deadline
    "trade_incomplete",  # a trade field is missing
    "trade_invalid",  # a trade field is not valid
    "trade_missing",  # the trade no longer exists
    "snapshot_item_after_as_of",  # a snapshot holds an object dated after its as_of
    "other",
)

# Product prefixes of the per-product codes (``swap_ir_curve_resolution_failed``).
_PRODUCTS: Final[tuple[str, ...]] = (
    "swap_ir",
    "swaption",
    "bond",
    "cds",
    "equity_option",
    "swap_inflation",
    "swaps_inflation",
    "fx_forward",
    "commodity_swap",
    "commodity",
)

# The object kind a code names, by its (product-free) suffix.
_MISSING_BY_SUFFIX: Final[tuple[tuple[str, str], ...]] = (
    ("credit_curve_resolution_failed", "credit_curve"),
    ("credit_curve_not_found", "credit_curve"),
    ("curve_set_not_found", "curve_set"),
    ("curve_resolution_failed", "curve"),
    ("curve_not_found", "curve"),
    ("index_resolution_failed", "index"),
    ("index_not_found", "index"),
    ("surface_resolution_failed", "vol_surface"),
    ("vol_surface_not_found", "vol_surface"),
    ("spot_resolution_failed", "spot"),
    ("spot_price_not_found", "commodity_spot_price"),
    ("model_not_found", "swaption_model"),
    ("snapshot_not_found", "snapshot"),
)

# ``details[].kind`` / ``entity`` labels -> object kind.
_KIND_LABELS: Final[dict[str, str]] = {
    "curve": "curve",
    "vol surface": "vol_surface",
    "volatility surface": "vol_surface",
    "credit curve": "credit_curve",
    "commodity curve": "commodity_curve",
    "commodity spot price": "commodity_spot_price",
    "spot price": "commodity_spot_price",
    "index": "index",
    "inflation index": "index",
    "fx spot": "fx_spot",
    "swaption model": "swaption_model",
    "snapshot": "snapshot",
    "market snapshot": "snapshot",
    "curve set": "curve_set",
}

# Keys that carry an id of an object of a kind (details of resolution errors).
_ID_KEYS: Final[tuple[tuple[str, str], ...]] = (
    ("curve_id", "curve"),
    ("discount_curve_id", "curve"),
    ("forwarding_curve_id", "curve"),
    ("credit_curve_id", "credit_curve"),
    ("index_id", "index"),
    ("vol_surface_id", "vol_surface"),
    ("surface_id", "vol_surface"),
    ("model_id", "swaption_model"),
    ("swaption_model_id", "swaption_model"),
    ("curve_set_id", "curve_set"),
    ("commodity_curve_id", "commodity_curve"),
    ("spot_price_id", "commodity_spot_price"),
    ("fx_spot_id", "fx_spot"),
    ("market_snapshot_id", "snapshot"),
)

_ENGINE_REFUSED: Final[frozenset[str]] = frozenset(
    {
        "engine_invalid_request",
        "engine_pricing_failed",
        "commodity_swap_refused",
        "commodity_curve_build_refused",
        "commodity_curve_build_not_found",
        "invalid_request",
    }
)
_ENGINE_DOWN: Final[frozenset[str]] = frozenset(
    {
        "engine_unavailable",
        "engine_unreachable",
        "engine_upstream_error",
        "engine_overloaded",
        "engine_client_unavailable",
        "md_unreachable",
        "md_upstream_error",
        "md_client_unavailable",
    }
)
_TIMED_OUT: Final[frozenset[str]] = frozenset({"engine_timeout", "timed_out"})
_ISO_DATE: Final[re.Pattern[str]] = re.compile(r"^\d{4}-\d{2}-\d{2}")


def base_code(code: str) -> str:
    """The code without its product (``swap_ir_curve_not_found`` -> ``curve_not_found``)."""

    for product in sorted(_PRODUCTS, key=len, reverse=True):
        prefix = f"{product}_"
        if (
            code.startswith(prefix)
            and code != "commodity_swap_refused"
            and not code.startswith("commodity_curve_build")
        ):
            rest = code[len(prefix) :]
            if rest == "not_found":
                return "trade_not_found"
            return rest
    return code


def _str(value: Any) -> str | None:  # noqa: ANN401 -- JSON leaf
    if isinstance(value, str) and value.strip():
        return value.strip()
    if isinstance(value, int | float) and not isinstance(value, bool):
        return str(value)
    return None


def _date(value: Any) -> str | None:  # noqa: ANN401 -- JSON leaf
    text = _str(value)
    return text[:10] if text is not None and _ISO_DATE.match(text) else None


def _first(details: Sequence[Mapping[str, Any]], *keys: str) -> str | None:
    for item in details:
        for key in keys:
            value = _str(item.get(key))
            if value is not None:
                return value
    return None


def _first_date(details: Sequence[Mapping[str, Any]], *keys: str) -> str | None:
    for item in details:
        for key in keys:
            value = _date(item.get(key))
            if value is not None:
                return value
    return None


def object_kind(label: Any) -> str | None:  # noqa: ANN401 -- JSON leaf
    """``"Commodity curve"`` / ``"vol_surface"`` -> ``commodity_curve`` / ``vol_surface``."""

    text = _str(label)
    if text is None:
        return None
    key = text.lower().replace("_", " ").strip()
    return _KIND_LABELS.get(key, key.replace(" ", "_"))


def _object_ref(details: Sequence[Mapping[str, Any]]) -> tuple[str | None, str | None]:
    """``(kind, id)`` of the first object id a details list names."""

    for item in details:
        for key, kind in _ID_KEYS:
            value = _str(item.get(key))
            if value is not None:
                return kind, value
    return None, None


def _clean(cause: dict[str, Any]) -> dict[str, Any]:
    return {k: v for k, v in cause.items() if v is not None and v != []}


def cause_of(  # noqa: PLR0911, PLR0912 -- one branch per family of codes
    code: str | None,
    message: str | None = None,
    details: Iterable[Any] | None = None,
    field: str | None = None,
) -> dict[str, Any]:
    """The structured cause of an error (see the module docstring)."""

    items = [d for d in (details or []) if isinstance(d, Mapping)]
    raw = (code or "").strip()
    c = base_code(raw)
    as_of = _first_date(items, "as_of")

    if c in ("pricing_as_of_mismatch", "pricing_as_of_before_curve_date"):
        dated = [d for d in items if d.get("reference_date") or d.get("as_of_date")]
        first = dated[0] if dated else (items[0] if items else {})
        kind = object_kind(first.get("kind") or first.get("entity"))
        if c == "pricing_as_of_before_curve_date" and kind is None and first.get("curve"):
            kind = "curve"
        name = _str(first.get("name")) or _str(first.get("curve"))
        entity = _str(first.get("entity"))
        if name is None and entity is not None and object_kind(entity) != kind:
            name = entity
        return _clean(
            {
                "type": "market_object_dated",
                "object_kind": kind,
                "object_id": _str(first.get("id")) or _str(first.get("curve_id")),
                "object_name": name,
                "date": _date(first.get("reference_date")) or _date(first.get("as_of_date")),
                "as_of": _date(first.get("as_of")) or as_of,
                "relation": "before" if c == "pricing_as_of_before_curve_date" else "differs",
                "engine_message": _first(items, "engine_detail", "engine_message"),
            }
        )

    if c == "missing_required_fixing":
        return _clean(
            {
                "type": "fixing_missing",
                "object_kind": "index",
                "index": _first(items, "index", "index_id", "index_name"),
                "date": _first_date(items, "fixing_date", "date"),
                "as_of": as_of,
                "engine_message": _first(items, "engine_detail", "engine_message"),
            }
        )

    if c in ("snapshot_missing_item", "snapshot_item_not_found"):
        first = items[0] if items else {}
        return _clean(
            {
                "type": "market_object_missing",
                "object_kind": object_kind(first.get("kind")),
                "object_id": _str(first.get("id")),
                "object_name": _str(first.get("name")),
                "snapshot_id": _str(first.get("market_snapshot_id")),
                "where": "snapshot",
                "more": max(0, len(items) - 1) or None,
            }
        )

    if c == "snapshot_item_after_as_of":
        first = items[0] if items else {}
        return _clean(
            {
                "type": "snapshot_item_after_as_of",
                "object_kind": object_kind(first.get("kind")),
                "object_id": _str(first.get("id")),
                "object_name": _str(first.get("name")),
                "date": _date(first.get("date")),
                "as_of": _date(first.get("as_of")),
            }
        )

    if c in ("quote_resolution_failed", "quote_not_found", "quote_without_value"):
        quotes = [q for q in (_str(d.get("canonical_id") or d.get("quote_id")) for d in items) if q]
        return _clean(
            {
                "type": "quote_missing",
                "object_kind": "quote",
                "quote_id": quotes[0] if quotes else None,
                "date": as_of,
                "as_of": as_of,
                "more": max(0, len(quotes) - 1) or None,
            }
        )

    for suffix, kind in _MISSING_BY_SUFFIX:
        if c == suffix:
            ref_kind, ref_id = _object_ref(items)
            return _clean(
                {
                    "type": "market_object_missing",
                    "object_kind": ref_kind or kind,
                    "object_id": ref_id,
                    "object_name": _first(items, "name", "curve_name", "entity_name"),
                    "role": _first(items, "role"),
                    "reason": _first(items, "reason") or _str(message),
                    "as_of": as_of,
                }
            )

    if c in ("invalid_market_input", "fixings_source_invalid"):
        first = items[0] if items else {}
        return _clean(
            {
                "type": "invalid_market_input",
                "object_kind": object_kind(first.get("kind") or first.get("entity_kind")),
                "object_name": _str(first.get("entity")) or _str(first.get("name")),
                "field": _str(first.get("field")) or field,
                "value": _str(first.get("value")),
                "allowed": first.get("allowed") if isinstance(first.get("allowed"), list) else None,
            }
        )

    if c in _TIMED_OUT or raw in _TIMED_OUT:
        return {"type": "timed_out"}

    if raw in _ENGINE_DOWN or c in _ENGINE_DOWN:
        return {"type": "engine_unavailable"}

    if raw in _ENGINE_REFUSED or c in _ENGINE_REFUSED or c.startswith("engine_"):
        engine_message = _first(items, "engine_message", "engine_detail")
        return _clean(
            {
                "type": "engine_refused",
                "engine_message": engine_message or _str(message),
                "field": _first(items, "field", "path") or field,
                "object_kind": object_kind(
                    "commodity curve" if _first(items, "commodity_curve") else None
                ),
                "object_name": _first(items, "commodity_curve", "commodity_curve_name"),
                "period_index": _first(items, "period_index"),
                "period": _first(items, "period"),
                "month": _first(items, "month"),
            }
        )

    if c == "missing_trade_fields":
        return _clean(
            {
                "type": "trade_incomplete",
                "field": field or _first(items, "field", "missing_field"),
                "fields": [f for f in (_str(d.get("field")) for d in items) if f] or None,
            }
        )
    if c in ("invalid_trade_field", "validation_error", "currency_mismatch"):
        return _clean({"type": "trade_invalid", "field": field or _first(items, "field", "loc")})
    if c == "trade_not_found":
        return {"type": "trade_missing"}
    return _clean({"type": "other", "field": field})


def with_cause(error: Any) -> Any:  # noqa: ANN401 -- stored JSON
    """``error`` with ``cause`` added (a dict with a ``code`` and no cause yet)."""

    if not isinstance(error, Mapping) or not error.get("code") or error.get("cause"):
        return error
    return {
        **error,
        "cause": cause_of(
            str(error["code"]), error.get("message"), error.get("details"), error.get("field")
        ),
    }


# ---------------------------------------------------------------------------
# Names of objects the details give by id (filled in by the API)
# ---------------------------------------------------------------------------

#: Object kind -> ``app.*`` table holding its ``name``.
NAME_TABLES: Final[dict[str, str]] = {
    "curve": "curves",
    "curve_set": "curve_sets",
    "index": "indices",
    "vol_surface": "vol_surfaces",
    "credit_curve": "credit_curves",
    "swaption_model": "swaption_models",
    "commodity_curve": "commodity_curves",
    "commodity_spot_price": "commodity_spot_prices",
    "fx_spot": "fx_spots",
    "snapshot": "market_snapshots",
}

_UUID: Final[re.Pattern[str]] = re.compile(
    r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"
)


def missing_names(causes: Iterable[Mapping[str, Any] | None]) -> dict[str, set[str]]:
    """Table -> ids of objects a cause names by id only."""

    out: dict[str, set[str]] = {}
    for cause in causes:
        if not cause or cause.get("object_name"):
            continue
        table = NAME_TABLES.get(str(cause.get("object_kind") or ""))
        oid = cause.get("object_id")
        if table and isinstance(oid, str) and _UUID.match(oid):
            out.setdefault(table, set()).add(oid)
    return out


def with_names(cause: dict[str, Any], names: Mapping[str, str]) -> dict[str, Any]:
    """``cause`` with ``object_name`` from ``names`` (id -> name) when it had none."""

    oid = cause.get("object_id")
    if not cause.get("object_name") and isinstance(oid, str) and oid in names:
        return {**cause, "object_name": names[oid]}
    return cause


def cause_key(cause: Mapping[str, Any]) -> tuple[str, ...]:
    """What two results must share to count as the same cause in a summary group."""

    return tuple(
        str(cause.get(k) or "")
        for k in (
            "type",
            "object_kind",
            "object_id",
            "object_name",
            "quote_id",
            "index",
            "date",
            "as_of",
            "field",
            "engine_message",
        )
    )


__all__ = [
    "CAUSE_TYPES",
    "NAME_TABLES",
    "base_code",
    "cause_key",
    "cause_of",
    "missing_names",
    "object_kind",
    "with_cause",
    "with_names",
]
