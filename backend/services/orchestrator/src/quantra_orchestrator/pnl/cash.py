"""Cash a trade settles between two dates, read from its priced result's flows.

The P&L report's cash pass prices the common trades on snapshot A at A's date
with their cash flows; for each trade the runner keeps only the signed sum of
the flows paid in the window ``(after, until]`` (A's date excluded, B's date
included), from the holder's side: received +, paid -, for one unit of the
position (the caller multiplies by the quantity).

Per product (the result fields the engine returns):

* ``swaps_ir`` (IBOR and overnight): ``fixed_leg_flows`` and
  ``floating_leg_flows`` by ``payment_date`` (coupons and notional
  exchanges); a ``Payer`` pays the fixed leg and receives the floating one, a
  ``Receiver`` the opposite (``swap_type`` of the trade).
* ``bonds_fixed`` / ``bonds_floating``: every ``cashflows`` entry (coupons,
  past-fixed coupons, redemption and amortisation) is received by the holder;
  the payment date is the notional flow's ``date`` or the coupon's
  ``accrual_end_date``.
* ``commodity_swaps``: every leg's ``flows`` by ``payment_date``; a leg's
  direction is the sign of its NPV against the sum of its flows' present
  values (the engine reports a paid leg with a negative NPV).
* ``fx_forwards``: no flow list; a forward whose ``maturity_date`` falls in
  the window settles its value, taken as its value on A's date.
* ``swaptions``: nothing settles before exercise (0).
* ``cds``, ``swaps_inflation``, ``equity_options``: the engine response holds
  no flows or settlement amount: not available (``None``); the line keeps
  roll - A as carry and the report counts it under ``cash_not_available``.
"""

from __future__ import annotations

import math
from collections.abc import Iterable, Mapping
from datetime import date
from typing import Any

NO_CASH_KINDS = frozenset({"swaptions"})
UNAVAILABLE_KINDS = frozenset({"cds", "swaps_inflation", "equity_options"})


def _day(value: object) -> date | None:
    if isinstance(value, date):
        return value
    if isinstance(value, str) and len(value) >= 10:  # noqa: PLR2004 -- ISO date
        try:
            return date.fromisoformat(value[:10])
        except ValueError:
            return None
    return None


def _amount(value: object) -> float:
    if isinstance(value, int | float) and not isinstance(value, bool) and math.isfinite(value):
        return float(value)
    return 0.0


def _window_sum(
    flows: Iterable[Mapping[str, Any]], after: date, until: date, *, date_keys: tuple[str, ...]
) -> tuple[float, int]:
    total, count = 0.0, 0
    for flow in flows:
        paid = next((d for d in (_day(flow.get(k)) for k in date_keys) if d is not None), None)
        if paid is not None and after < paid <= until:
            total += _amount(flow.get("amount"))
            count += 1
    return total, count


def cash_in_window(  # noqa: PLR0911 -- one return per product family
    kind: str,
    result: Mapping[str, Any],
    request: Mapping[str, Any] | None,
    *,
    after: date,
    until: date,
) -> tuple[float | None, int]:
    """``(cash per unit, flows counted)``; cash ``None`` when the product reports none."""

    if kind in NO_CASH_KINDS:
        return 0.0, 0
    if kind in UNAVAILABLE_KINDS:
        return None, 0
    if kind == "swaps_ir":
        side = str((request or {}).get("swap_type") or "")
        if side not in ("Payer", "Receiver"):
            return None, 0
        fixed, n_fixed = _window_sum(
            result.get("fixed_leg_flows") or [], after, until, date_keys=("payment_date",)
        )
        floating, n_float = _window_sum(
            result.get("floating_leg_flows") or [], after, until, date_keys=("payment_date",)
        )
        sign = 1.0 if side == "Payer" else -1.0
        return sign * (floating - fixed), n_fixed + n_float
    if kind in ("bonds_fixed", "bonds_floating"):
        total, count = 0.0, 0
        for entry in result.get("cashflows") or []:
            flow = entry.get("flow") if isinstance(entry, Mapping) else None
            if not isinstance(flow, Mapping):
                continue
            paid = _day(flow.get("date")) or _day(flow.get("accrual_end_date"))
            if paid is not None and after < paid <= until:
                total += _amount(flow.get("amount"))
                count += 1
        return total, count
    if kind == "commodity_swaps":
        total, count = 0.0, 0
        for leg in result.get("legs") or []:
            flows = leg.get("flows") or []
            pv = sum(_amount(f.get("present_value")) for f in flows)
            sign = -1.0 if pv * _amount(leg.get("npv")) < 0 else 1.0
            leg_total, leg_count = _window_sum(flows, after, until, date_keys=("payment_date",))
            total += sign * leg_total
            count += leg_count
        return total, count
    if kind == "fx_forwards":
        maturity = _day(result.get("maturity_date"))
        if maturity is not None and after < maturity <= until:
            return _amount(result.get("npv")), 1
        return 0.0, 0
    return None, 0


__all__ = ["NO_CASH_KINDS", "UNAVAILABLE_KINDS", "cash_in_window"]
