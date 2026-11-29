"""Strict readers for the market-data entities the translator turns into engine specs.

Curves, indices, vol surfaces, credit curves and inflation indices are stored as
loose JSON (``points: list[dict]``, ``body: dict``), so the translator is the
only place their convention fields are validated. Every convention reader here
follows one rule:

* absent / ``null`` → the documented default for that field;
* a valid value → that value;
* anything else (an enum name the engine does not have, a number given as a
  string, a string where a boolean belongs, an unknown tenor unit) → a typed
  error naming the entity, the field, the value received and, for enums, the
  allowed names. Never a silent fallback to the default.

Enum fields take the engine's enum *member names* (``"Actual360"``,
``"ModifiedFollowing"``, ``"Semiannual"``), the spelling of the engine's JSON
API. Integers are rejected: the generated FlatBuffers enums are numbered
alphabetically, so an integer is never a meaningful convention.

Which exception is raised depends on the entity being read: the translator
opens a :func:`reading` scope (``CurveTranslationError`` for a curve,
``VolSurfaceTranslationError`` for a vol surface, ...) and every reader called
inside it raises that class with the scope's location details merged in, so
each product maps the failure to its existing 422 code.
"""

from __future__ import annotations

import functools
import re
from collections.abc import Iterator, Mapping, Sequence
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass, field
from typing import Any, Final, Protocol

from quantra_common.engine_client._generated.quantra.enums.TimeUnit import TimeUnit


class DetailedErrorFactory(Protocol):
    """An exception class constructed as ``cls(reason, details=[...])``."""

    def __call__(
        self, reason: str, *, details: list[dict[str, Any]] | None = None
    ) -> Exception: ...


@dataclass(frozen=True, slots=True)
class _Scope:
    error: DetailedErrorFactory
    label: str
    detail: dict[str, Any] = field(default_factory=dict)


_SCOPE: ContextVar[_Scope | None] = ContextVar("quantra_reader_scope", default=None)


def _default_error(reason: str, *, details: list[dict[str, Any]] | None = None) -> Exception:
    # Imported lazily: the translator defines the error classes and imports
    # this module, so a top-level import would be circular.
    from quantra_orchestrator.pricing._translator import CurveTranslationError  # noqa: PLC0415

    return CurveTranslationError(reason, details=details)


@contextmanager
def reading(
    error: DetailedErrorFactory | None = None,
    label: str | None = None,
    **detail: Any,  # noqa: ANN401 -- location details are free-form JSON
) -> Iterator[None]:
    """Open (or refine) the entity scope the readers report errors against.

    A nested scope inherits the outer error class and label unless it sets its
    own, and merges its location ``detail`` (``curve``, ``point_index``, ...)
    over the outer one.
    """

    outer = _SCOPE.get()
    scope = _Scope(
        error=error or (outer.error if outer is not None else _default_error),
        label=label or (outer.label if outer is not None else "request"),
        detail={**(outer.detail if outer is not None else {}), **detail},
    )
    token = _SCOPE.set(scope)
    try:
        yield
    finally:
        _SCOPE.reset(token)


def invalid(
    field_name: str,
    value: Any,  # noqa: ANN401 -- echoes whatever the caller sent
    reason: str,
    *,
    allowed: Sequence[str] | None = None,
) -> Exception:
    """Build the scope's typed error for one invalid field."""

    scope = _SCOPE.get()
    error = scope.error if scope is not None else _default_error
    label = scope.label if scope is not None else "request"
    entry: dict[str, Any] = {
        **(scope.detail if scope is not None else {}),
        "field": field_name,
        "value": value,
        "reason": reason,
    }
    if allowed is not None:
        entry["allowed"] = list(allowed)
    return error(f"{label}: field {field_name!r} = {value!r} is invalid: {reason}", details=[entry])


def missing(field_name: str, reason: str) -> Exception:
    """Build the scope's typed error for one required field that is absent."""

    scope = _SCOPE.get()
    error = scope.error if scope is not None else _default_error
    label = scope.label if scope is not None else "request"
    entry: dict[str, Any] = {
        **(scope.detail if scope is not None else {}),
        "missing_field": field_name,
        "reason": reason,
    }
    return error(f"{label}: required field {field_name!r} is missing: {reason}", details=[entry])


@functools.cache
def _enum_names(enum_cls: type) -> tuple[str, ...]:
    members = [
        (value, name)
        for name, value in vars(enum_cls).items()
        if not name.startswith("_") and isinstance(value, int) and not isinstance(value, bool)
    ]
    return tuple(name for _value, name in sorted(members))


def enum_names(enum_cls: type) -> list[str]:
    """Member names of a generated FlatBuffers enum class, in value order (computed once)."""

    return list(_enum_names(enum_cls))


def enum_value(
    enum_cls: type,
    value: object,
    default: int,
    field_name: str,
    *,
    allowed: Sequence[str] | None = None,
) -> int:
    """Read one enum field by member name; absent → ``default``."""

    if value is None:
        return default
    names = list(allowed) if allowed is not None else enum_names(enum_cls)
    if isinstance(value, str) and value in names:
        member = getattr(enum_cls, value, None)
        if isinstance(member, int) and not isinstance(member, bool):
            return member
    raise invalid(
        field_name,
        value,
        f"expected one of the {enum_cls.__name__} names",
        allowed=names,
    )


def require_enum(
    enum_cls: type,
    value: object,
    field_name: str,
    *,
    allowed: Sequence[str] | None = None,
) -> int:
    """Read one REQUIRED enum field by member name."""

    if value is None:
        raise missing(field_name, f"expected one of the {enum_cls.__name__} names")
    return enum_value(enum_cls, value, 0, field_name, allowed=allowed)


def int_value(value: object, default: int, field_name: str, *, minimum: int | None = None) -> int:
    """Read one integer field; absent → ``default``. A whole float (``2.0``) is accepted."""

    if value is None:
        result = default
    elif (
        isinstance(value, bool)
        or not isinstance(value, int | float)
        or (isinstance(value, float) and not value.is_integer())
    ):
        raise invalid(field_name, value, "expected an integer")
    else:
        result = int(value)
    if minimum is not None and result < minimum:
        raise invalid(field_name, value, f"must be >= {minimum}")
    return result


def float_value(value: object, default: float, field_name: str) -> float:
    """Read one number field; absent → ``default``. Strings and booleans are rejected."""

    if value is None:
        return default
    if isinstance(value, bool) or not isinstance(value, int | float):
        raise invalid(field_name, value, "expected a number")
    return float(value)


def bool_value(value: object, default: bool, field_name: str) -> bool:
    """Read one JSON boolean; absent → ``default``. ``"false"`` is rejected, not truthy."""

    if value is None:
        return default
    if not isinstance(value, bool):
        raise invalid(field_name, value, "expected true or false")
    return value


# ---------------------------------------------------------------------------
# Periods (tenors, lags)
# ---------------------------------------------------------------------------

_UNIT_NAMES: Final[dict[str, int]] = {
    "days": TimeUnit.Days,
    "day": TimeUnit.Days,
    "d": TimeUnit.Days,
    "weeks": TimeUnit.Weeks,
    "week": TimeUnit.Weeks,
    "w": TimeUnit.Weeks,
    "months": TimeUnit.Months,
    "month": TimeUnit.Months,
    "m": TimeUnit.Months,
    "years": TimeUnit.Years,
    "year": TimeUnit.Years,
    "y": TimeUnit.Years,
}
ACCEPTED_UNITS: Final[tuple[str, ...]] = ("Days", "Weeks", "Months", "Years", "D", "W", "M", "Y")

_PERIOD_RE: Final[re.Pattern[str]] = re.compile(r"^\s*(\d+)\s*([DdWwMmYy])\s*$")


class PeriodError(ValueError):
    """A value that is not a period; ``reason`` says why."""


def parse_unit(unit: object) -> int:
    """Map a tenor unit (``"Months"``, ``"M"``, case-insensitive) to ``TimeUnit``."""

    if isinstance(unit, str):
        member = _UNIT_NAMES.get(unit.strip().lower())
        if member is not None:
            return member
    raise PeriodError(f"unknown tenor unit {unit!r}; expected one of {', '.join(ACCEPTED_UNITS)}")


def parse_period(value: object) -> tuple[int, int]:
    """Parse ``"18M"`` / ``{"n": 18, "unit": "Months"}`` into ``(n, TimeUnit)``.

    Raises :class:`PeriodError` for anything else: a missing unit, a numeric
    string ``n``, an unknown unit (``"months"`` is accepted, ``"Mo"`` is not).
    """

    if isinstance(value, str):
        match = _PERIOD_RE.match(value)
        if match is None:
            raise PeriodError(f"expected a tenor such as '6M' or '5Y', got {value!r}")
        return int(match.group(1)), parse_unit(match.group(2))
    if isinstance(value, Mapping):
        n = value.get("n")
        if (
            isinstance(n, bool)
            or not isinstance(n, int | float)
            or (isinstance(n, float) and not n.is_integer())
        ):
            raise PeriodError(f"tenor 'n' must be an integer, got {n!r}")
        if value.get("unit") is None:
            raise PeriodError("tenor 'unit' is missing")
        return int(n), parse_unit(value.get("unit"))
    raise PeriodError(
        f"expected a tenor such as '6M' or {{'n': 6, 'unit': 'Months'}}, got {value!r}"
    )


def period_from_fields(
    inner: Mapping[str, Any],
    *,
    key: str = "tenor",
    number_key: str = "tenor_number",
    unit_key: str = "tenor_time_unit",
) -> tuple[int, int] | None:
    """Read a tenor from ``inner[key]`` or the split ``number_key`` / ``unit_key`` pair.

    Returns ``None`` when neither form is present; raises the scope's typed error
    when one is present but malformed.
    """

    raw = inner.get(key)
    if raw is not None:
        try:
            return parse_period(raw)
        except PeriodError as exc:
            raise invalid(key, raw, str(exc)) from None
    if inner.get(number_key) is not None:
        split = {"n": inner.get(number_key), "unit": inner.get(unit_key)}
        try:
            return parse_period(split)
        except PeriodError as exc:
            raise invalid(f"{number_key}/{unit_key}", split, str(exc)) from None
    return None


__all__ = [
    "ACCEPTED_UNITS",
    "DetailedErrorFactory",
    "PeriodError",
    "bool_value",
    "enum_names",
    "enum_value",
    "float_value",
    "int_value",
    "invalid",
    "missing",
    "parse_period",
    "parse_unit",
    "period_from_fields",
    "reading",
    "require_enum",
]
