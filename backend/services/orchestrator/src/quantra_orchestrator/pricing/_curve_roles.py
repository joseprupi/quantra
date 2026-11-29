"""Curve roles: one vocabulary and one assignment rule for the rate products.

A curve reaches a pricer with an optional role tag: the request ``CurveRef.role``,
the inline curve's ``body.role``, or the curve set's ``curve_refs[].role``.
Tags are case-insensitive and drawn from a closed vocabulary; an unknown tag is
a 422 instead of falling back to list order (a curve set authored
forward-first used to price every swap with the curves exchanged).

Assignment for a product that needs a discount and a forwarding curve:

* when any curve carries a tag, every curve must: the curve tagged
  ``discount`` discounts, the one tagged ``forwarding`` (aliases ``forward``,
  ``forecast``, ``projection``) projects, and a missing forwarding tag means
  single-curve (the discount curve projects too). Curves tagged with another
  product's role (``dividend``, ``inflation``, ...) are carried but unused;
* when no curve is tagged, list order decides: first = discount, second =
  forwarding; a third untagged curve is ambiguous and rejected.
"""

from __future__ import annotations

from collections.abc import Callable, Sequence
from typing import Any, Final

from quantra_orchestrator.pricing._translator import CurveRole

DISCOUNT: Final[str] = "discount"
FORWARDING: Final[str] = "forwarding"

_ALIASES: Final[dict[str, str]] = {
    "discount": DISCOUNT,
    "discounting": DISCOUNT,
    "forwarding": FORWARDING,
    "forward": FORWARDING,
    "forecast": FORWARDING,
    "forecasting": FORWARDING,
    "projection": FORWARDING,
    # Roles of other products: accepted (a shared curve set may carry them),
    # never used by the rate products.
    "dividend": "dividend",
    "nominal": "nominal",
    "inflation": "inflation",
    "credit": "credit",
}
ALLOWED_ROLES: Final[tuple[str, ...]] = tuple(sorted(_ALIASES))


def normalise_role(raw: object) -> str | None:
    """Canonical role for a tag (``None`` when untagged); ``ValueError`` when unknown."""

    if raw is None or raw == "":
        return None
    if isinstance(raw, str):
        role = _ALIASES.get(raw.strip().lower())
        if role is not None:
            return role
    msg = f"unknown curve role {raw!r}; expected one of {', '.join(ALLOWED_ROLES)}"
    raise ValueError(msg)


def assign_rate_roles(
    curve_ids: Sequence[str],
    roles: Sequence[str | None],
    *,
    fail: Callable[[str, list[dict[str, Any]]], Exception],
) -> dict[CurveRole, str]:
    """Map the discount / forwarding roles onto engine curve ids (see module doc)."""

    if not curve_ids:
        return {}
    tagged = [role is not None for role in roles]
    if any(tagged):
        if not all(tagged):
            untagged = [cid for cid, role in zip(curve_ids, roles, strict=True) if role is None]
            raise fail(
                "Some curves carry a role and some do not: tag every curve "
                f"(untagged: {', '.join(untagged)}).",
                [{"curve": cid, "rule": "missing_role"} for cid in untagged],
            )
        by_role: dict[str, list[str]] = {}
        for cid, role in zip(curve_ids, roles, strict=True):
            assert role is not None  # nosec B101 - all tagged
            by_role.setdefault(role, [])
            if cid not in by_role[role]:
                by_role[role].append(cid)
        for role in (DISCOUNT, FORWARDING):
            if len(by_role.get(role, [])) > 1:
                raise fail(
                    f"More than one curve carries the {role!r} role: {', '.join(by_role[role])}.",
                    [{"role": role, "curves": by_role[role], "rule": "duplicate_role"}],
                )
        discount = by_role.get(DISCOUNT)
        if not discount:
            raise fail(
                "No curve carries the 'discount' role.",
                [{"role": DISCOUNT, "rule": "missing_role"}],
            )
        forwarding = by_role.get(FORWARDING) or discount
        return {CurveRole.DISCOUNT: discount[0], CurveRole.FORWARDING: forwarding[0]}

    distinct = list(dict.fromkeys(curve_ids))
    if len(distinct) > 2:  # noqa: PLR2004 -- discount + forwarding
        raise fail(
            f"{len(distinct)} untagged curves: with more than two curves each one needs "
            "a role ('discount', 'forwarding').",
            [{"curves": distinct, "rule": "ambiguous_roles"}],
        )
    return {
        CurveRole.DISCOUNT: distinct[0],
        CurveRole.FORWARDING: distinct[1] if len(distinct) > 1 else distinct[0],
    }


__all__ = ["ALLOWED_ROLES", "DISCOUNT", "FORWARDING", "assign_rate_roles", "normalise_role"]
