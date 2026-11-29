"""Sensitivity runs: which curve quotes a run bumps, and the bumped markets.

A ``sensitivity`` run (``POST /v1/runs`` with ``kind: sensitivity``) values a
book once (the base) and once per scenario. A scenario bumps one quote of one
curve (``per_quote``) or every quote of one curve (``parallel``) by
``bump_bp`` basis points; only the trades whose market uses that curve are
re-priced, from their stored trade blocks
(:mod:`~quantra_orchestrator.runs.trade_blocks`) and a market block
(``Pricing``) either patched in place (the bumped values overwritten at their
engine paths, see :func:`~quantra_orchestrator.runs.fb_blocks.find_values`) or built again
with the bumped value (a quote linked to market data, a value the translator
writes transformed, a market whose request has no ``Pricing`` table).

This module is pure: the scenarios planned when the run is created
(:func:`plan_scenarios`) and the bumped copy of a resolved market
(:func:`bumped_market`). The runner side is in
:mod:`~quantra_orchestrator.runs.executor` (``_run_scenarios``).

What a quote is: a curve point's value. Bumped: rates (deposit, FRA, OIS,
swap helper ``rate``; zero / forward rate points; inflation swap helpers'
``quote_value``; cross-currency basis ``spread``), inline or linked to a
market-data series (``quote_id``). Refused (listed, never skipped): prices
(futures, bonds), FX swap points and discount factors, which a bump in basis
points does not apply to.
"""

from __future__ import annotations

import copy
import dataclasses
import os
from collections.abc import Mapping, Sequence
from typing import Any, Final

BP: Final[float] = 1e-4
MAX_BUMP_BP: Final[float] = 1000.0

_RATE_HELPERS: Final[frozenset[str]] = frozenset(
    {"DepositHelper", "FRAHelper", "OISHelper", "DatedOISHelper", "SwapHelper"}
)
_VALUE_POINT_KEYS: Final[dict[str, tuple[str, ...]]] = {
    "ZeroRatePoint": ("zero_rate", "zeroRate"),
    "ForwardRatePoint": ("forward_rate", "forwardRate"),
}
_INFLATION_HELPERS: Final[frozenset[str]] = frozenset(
    {"ZeroCouponInflationSwapHelper", "YearOnYearInflationSwapHelper"}
)
_NOT_A_RATE: Final[dict[str, str]] = {
    "DiscountFactorPoint": "a discount factor",
    "FutureHelper": "a futures price",
    "BondHelper": "a bond price",
    "FxSwapHelper": "FX swap points",
}
REFUSED_NOT_A_RATE: Final[str] = "sensitivity_quote_not_a_rate"
REFUSED_NO_VALUE: Final[str] = "sensitivity_quote_without_value"


def patching_enabled() -> bool:
    """``RUN_SENSITIVITY_PATCH`` (runner, default on): ``0`` builds every scenario's
    market block again instead of patching it (a check of the patching)."""

    return os.environ.get("RUN_SENSITIVITY_PATCH", "1").strip() not in ("0", "false", "off")


PRICE_ONLY_ENV: Final[str] = "RUN_PRICE_ONLY"


def price_only_enabled() -> bool:
    """``RUN_PRICE_ONLY`` (runner): ``auto`` (default) sends the scenario requests with
    the engine's ``price_only`` (the response holds only the NPVs; engine >= 0.17.5);
    ``off`` asks for the full response and reads its NPVs (the 0.11.2 decoding)."""

    raw = os.environ.get(PRICE_ONLY_ENV, "auto").strip().lower()
    return raw not in ("off", "0", "false", "no")


@dataclasses.dataclass(frozen=True, slots=True)
class QuoteRef:
    """One bumpable value of a curve: its point and the key holding the number."""

    index: int
    key: str
    quote_id: str | None = None


def _inner(point: Any) -> dict[str, Any]:  # noqa: ANN401 -- JSON
    if not isinstance(point, Mapping):
        return {}
    inner = point.get("point", point)
    return dict(inner) if isinstance(inner, Mapping) else {}


def _quote_id(inner: Mapping[str, Any]) -> str | None:
    for key in ("quote_id", "quoteId"):
        value = inner.get(key)
        if isinstance(value, str) and value:
            return value
    return None


def classify_point(point: Any) -> tuple[QuoteRef | None, str | None, str | None]:  # noqa: ANN401
    """``(quote, refusal code, message)`` of a curve point (index set by the caller)."""

    kind = str(point.get("point_type") or "") if isinstance(point, Mapping) else ""
    inner = _inner(point)
    qid = _quote_id(inner)
    if kind in _NOT_A_RATE:
        return (
            None,
            REFUSED_NOT_A_RATE,
            f"The point is {_NOT_A_RATE[kind]}, not a rate: a basis-point bump does not apply.",
        )
    keys: tuple[str, ...]
    if kind in _VALUE_POINT_KEYS:
        keys = _VALUE_POINT_KEYS[kind]
    elif kind in _INFLATION_HELPERS:
        keys = ("quote_value", "quoteValue")
    elif kind == "CrossCcyBasisHelper":
        keys = ("spread",)
    elif kind in _RATE_HELPERS or not kind:
        if any(k in inner for k in ("price", "futures_price")) and "rate" not in inner:
            return (
                None,
                REFUSED_NOT_A_RATE,
                "The point is quoted as a price, not a rate: a basis-point bump does not apply.",
            )
        keys = ("rate",)
    else:
        return None, REFUSED_NOT_A_RATE, f"Point type {kind} is not a rate quote."
    for key in keys:
        value = inner.get(key)
        if isinstance(value, int | float) and not isinstance(value, bool):
            return QuoteRef(-1, key), None, None
    if qid is not None:
        return QuoteRef(-1, keys[0], qid), None, None
    return None, REFUSED_NO_VALUE, "The point has neither a numeric value nor a quote id."


_UNITS: Final[dict[str, str]] = {
    "Days": "D",
    "Weeks": "W",
    "Months": "M",
    "Years": "Y",
    "D": "D",
    "W": "W",
    "M": "M",
    "Y": "Y",
}


def pillar_label(point: Any, index: int) -> str:  # noqa: ANN401 -- JSON
    """The point's tenor (``5Y``) or date; ``#<index>`` when it has neither."""

    inner = _inner(point)
    n = inner.get("tenor_number")
    unit = inner.get("tenor_time_unit")
    if n is None and isinstance(inner.get("tenor"), Mapping):
        n = inner["tenor"].get("n")
        unit = inner["tenor"].get("unit")
    if isinstance(n, int) and isinstance(unit, str):
        return f"{n}{_UNITS.get(unit, unit)}"
    for key in ("date", "maturity_date", "end_date"):
        value = inner.get(key)
        if isinstance(value, str) and value:
            return value
    fwd = inner.get("months_to_start")
    end = inner.get("months_to_end")
    if isinstance(fwd, int) and isinstance(end, int):
        return f"{fwd}x{end}"
    return f"#{index}"


def quote_label(point: Any, index: int) -> str:  # noqa: ANN401 -- JSON
    kind = str(point.get("point_type") or "") if isinstance(point, Mapping) else ""
    inner = _inner(point)
    qid = _quote_id(inner)
    if qid is not None:
        return qid
    short = kind.removesuffix("Helper").removesuffix("Point") or "point"
    return f"{short} {pillar_label(point, index)}"


def plan_scenarios(curves: Sequence[Mapping[str, Any]], mode: str) -> list[dict[str, Any]]:
    """The run's scenarios, numbered from 0, over ``curves`` (``{id, name, currency, points}``).

    ``per_quote``: one per point (refused points included, ``method:
    refused`` with a code); ``parallel``: one per curve bumping all its
    bumpable points (the refused ones listed in ``not_bumped``).
    """

    out: list[dict[str, Any]] = []
    for curve in curves:
        points = list(curve.get("points") or [])
        base = {
            "curve_id": str(curve["id"]),
            "curve_name": curve.get("name"),
            "currency": curve.get("currency"),
        }
        quotes: list[dict[str, Any]] = []
        refused: list[dict[str, Any]] = []
        for i, point in enumerate(points):
            ref, code, message = classify_point(point)
            item = {
                "quote_index": i,
                "pillar": pillar_label(point, i),
                "quote_label": quote_label(point, i),
            }
            if ref is None:
                refused.append({**item, "code": code, "message": message})
            else:
                quotes.append({**item, "key": ref.key, "quote_id": ref.quote_id})
        if mode == "parallel":
            scenario: dict[str, Any] = {
                **base,
                "quote_index": None,
                "pillar": None,
                "quote_label": "parallel",
                "points": quotes,
                "not_bumped": refused,
            }
            if not quotes:
                scenario |= {
                    "method": "refused",
                    "code": REFUSED_NOT_A_RATE,
                    "message": "No point of the curve is a rate quote.",
                }
            out.append(scenario)
            continue
        by_index = {q["quote_index"]: q for q in quotes} | {r["quote_index"]: r for r in refused}
        for i in sorted(by_index):
            item = by_index[i]
            if "code" in item:
                out.append({**base, **item, "method": "refused"})
            else:
                out.append({**base, **item, "points": [item]})
    for n, scenario in enumerate(out):
        scenario["scenario"] = n
    return out


def bumps_of(scenario: Mapping[str, Any]) -> list[QuoteRef]:
    """The values a scenario moves (empty: refused)."""

    if scenario.get("method") == "refused":
        return []
    return [
        QuoteRef(int(p["quote_index"]), str(p["key"]), p.get("quote_id"))
        for p in scenario.get("points") or []
    ]


def _curve_key(curve: Any) -> str:  # noqa: ANN401 -- a resolved curve
    return str(curve.id) if getattr(curve, "id", None) is not None else str(curve.name)


def market_curve_ids(resolved: Any) -> set[str]:  # noqa: ANN401 -- a resolved market
    """The curves of a resolved market a bump can reach (``set()``: none)."""

    curves = getattr(resolved, "curves", None)
    if curves is None:
        return set()
    ids = {_curve_key(c) for c in curves}
    inflation = getattr(resolved, "inflation_curve", None)
    if inflation is not None:
        ids.add(_curve_key(inflation))
    return ids


def base_values(resolved: Any, curve_id: str, refs: Sequence[QuoteRef]) -> list[float] | None:  # noqa: ANN401
    """The current numbers of ``refs`` in the market's copy of the curve (None: not found)."""

    quote_map = {str(q.canonical_id): float(q.value) for q in getattr(resolved, "quotes", ())}
    curve = _find_curve(resolved, curve_id)
    if curve is None:
        return None
    points = list(curve.points or [])
    out: list[float] = []
    for ref in refs:
        if ref.index >= len(points):
            return None
        inner = _inner(points[ref.index])
        qid = _quote_id(inner)
        if qid is not None:
            if qid not in quote_map:
                return None
            out.append(quote_map[qid])
            continue
        value = inner.get(ref.key)
        if not isinstance(value, int | float) or isinstance(value, bool):
            return None
        out.append(float(value))
    return out


def _find_curve(resolved: Any, curve_id: str) -> Any:  # noqa: ANN401
    for curve in getattr(resolved, "curves", ()) or ():
        if _curve_key(curve) == curve_id:
            return curve
    inflation = getattr(resolved, "inflation_curve", None)
    if inflation is not None and _curve_key(inflation) == curve_id:
        return inflation
    return None


def _with_points(curve: Any, points: list[Any]) -> Any:  # noqa: ANN401
    if hasattr(curve, "model_copy"):
        return curve.model_copy(update={"points": points})
    return dataclasses.replace(curve, points=points)


def bumped_market(
    resolved: Any,  # noqa: ANN401 -- a resolved market
    curve_id: str,
    values: Mapping[int, tuple[str, float]],
) -> Any:  # noqa: ANN401
    """A copy of ``resolved`` whose curve ``curve_id`` has the points ``values`` set.

    ``values``: point index -> (value key, new number). A point linked to a
    market-data quote gets the number inline (its quote id removed) so only
    this curve's point moves, as the per-quote scenario means.
    """

    def bump(curve: Any) -> Any:  # noqa: ANN401
        points = copy.deepcopy(list(curve.points or []))
        for index, (key, value) in values.items():
            wrapped = points[index]
            inner = wrapped.get("point", wrapped) if isinstance(wrapped, dict) else None
            if not isinstance(inner, dict):
                msg = f"point {index} of curve {curve_id} is not an object"
                raise TypeError(msg)
            inner.pop("quote_id", None)
            inner.pop("quoteId", None)
            inner[key] = value
        return _with_points(curve, points)

    curves = tuple(
        bump(c) if _curve_key(c) == curve_id else c for c in getattr(resolved, "curves", ())
    )
    update: dict[str, Any] = {"curves": curves}
    inflation = getattr(resolved, "inflation_curve", None)
    if inflation is not None and _curve_key(inflation) == curve_id:
        update["inflation_curve"] = bump(inflation)
    return dataclasses.replace(resolved, **update)


__all__ = [
    "BP",
    "MAX_BUMP_BP",
    "PRICE_ONLY_ENV",
    "REFUSED_NOT_A_RATE",
    "REFUSED_NO_VALUE",
    "QuoteRef",
    "base_values",
    "bumped_market",
    "bumps_of",
    "classify_point",
    "market_curve_ids",
    "patching_enabled",
    "pillar_label",
    "plan_scenarios",
    "price_only_enabled",
    "quote_label",
]
