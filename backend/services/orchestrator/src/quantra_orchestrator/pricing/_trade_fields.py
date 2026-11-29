"""Strict readers for the optional convention fields of a product trade body.

The ``/v1/price/*`` trade bodies are loose JSON objects. Historically the
per-product wire layers hardcoded most conventions (schedule calendar /
frequency / rolls, day counts, yield conventions, swaption exercise and
settlement) and read the few keys they did honour through *loose* lookups
that fell back to a default on an unrecognised value. Both made an input the
caller sent disappear without a trace: the price came back unchanged.

These readers are the strict replacement. Each reads ONE optional field:

* absent / ``None`` → the documented default (the value the wire layer always
  used, so a body without the key prices exactly as before);
* a valid value → that value on the wire;
* anything else (an unknown enum member name, a wrong JSON type, an object
  where a scalar belongs) → the typed 422 ``invalid_trade_field`` naming the
  product, the field path, the value received and, for enums, the allowed
  names. Never a silent fallback.

Enum fields take the engine's enum *member names* (``"Semiannual"``,
``"ActualActualISMA"``, ``"ModifiedFollowing"``, ...), the same spelling the
engine's JSON API uses. Integers are rejected: the generated FlatBuffers enums
are alphabetical, so an integer is never a meaningful convention.
"""

from __future__ import annotations

import functools
import math
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import date
from typing import Any, Final

from fastapi import HTTPException, status

from quantra_common.engine_client._generated.quantra.enums.BusinessDayConvention import (
    BusinessDayConvention,
)
from quantra_common.engine_client._generated.quantra.enums.Calendar import Calendar
from quantra_common.engine_client._generated.quantra.enums.Compounding import Compounding
from quantra_common.engine_client._generated.quantra.enums.DateGenerationRule import (
    DateGenerationRule,
)
from quantra_common.engine_client._generated.quantra.enums.DayCounter import DayCounter
from quantra_common.engine_client._generated.quantra.enums.Frequency import Frequency
from quantra_common.engine_client._generated.quantra.Schedule import ScheduleT
from quantra_common.engine_client._generated.quantra.Yield import YieldT

INVALID_TRADE_FIELD_CODE: Final[str] = "invalid_trade_field"


class InvalidTradeFieldError(HTTPException):
    """422 raised when a trade-body field carries a value the pricer cannot use.

    One entry per offending field in ``details``: ``product``, ``field`` (the
    dotted path inside the trade body, e.g. ``schedule.frequency``), ``value``
    (as received), ``reason`` and, for enum fields, ``allowed``. Shared by
    every product so a client branches on one code.
    """

    code: Final[str] = INVALID_TRADE_FIELD_CODE

    def __init__(
        self,
        *,
        product: str,
        field: str,
        value: Any,  # noqa: ANN401 -- echoes whatever the caller sent
        reason: str,
        allowed: Sequence[str] | None = None,
    ) -> None:
        super().__init__(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail=f"Invalid {product} trade field '{field}': {reason}",
        )
        entry: dict[str, Any] = {
            "product": product,
            "field": field,
            "value": value,
            "reason": reason,
        }
        if allowed is not None:
            entry["allowed"] = list(allowed)
        self.details: list[dict[str, Any]] = [entry]


@functools.cache
def _enum_members(enum_cls: type) -> tuple[tuple[str, ...], frozenset[str]]:
    """Member names of a generated enum class in value order, plus a lookup set.

    Computed once per class: the generated FlatBuffers enums are plain classes
    of int constants that never change at runtime, and the trade readers ask
    for the same few dozen classes on every trade of every request.
    """

    members = [
        (value, name)
        for name, value in vars(enum_cls).items()
        if not name.startswith("_") and isinstance(value, int) and not isinstance(value, bool)
    ]
    names = tuple(name for _value, name in sorted(members))
    return names, frozenset(names)


def enum_member_names(enum_cls: type) -> list[str]:
    """The member names of a generated FlatBuffers enum class, in value order."""

    return list(_enum_members(enum_cls)[0])


def read_enum(
    body: Mapping[str, Any],
    key: str,
    enum_cls: type,
    default: int,
    *,
    product: str,
    path: str = "",
    allowed: Sequence[str] | None = None,
) -> int:
    """Read an optional enum field by member name; absent → ``default``.

    ``allowed`` narrows the accepted names to a subset of the enum (e.g. a
    swaption's exercise styles); by default every member is accepted.
    """

    value = body.get(key)
    if value is None:
        return default
    if isinstance(value, str) and (
        value in allowed if allowed is not None else value in _enum_members(enum_cls)[1]
    ):
        member = getattr(enum_cls, value, None)
        if isinstance(member, int) and not isinstance(member, bool):
            return member
    names = list(allowed) if allowed is not None else enum_member_names(enum_cls)
    raise InvalidTradeFieldError(
        product=product,
        field=f"{path}{key}",
        value=value,
        reason=(
            f"expected one of the {enum_cls.__name__} names."
            if allowed is None
            else f"not accepted here; expected one of: {', '.join(names)}."
        ),
        allowed=names,
    )


def read_float(
    body: Mapping[str, Any],
    key: str,
    default: float,
    *,
    product: str,
    path: str = "",
) -> float:
    """Read an optional number; absent → ``default``. Booleans / strings are rejected."""

    value = body.get(key)
    if value is None:
        return default
    if isinstance(value, bool) or not isinstance(value, int | float):
        raise InvalidTradeFieldError(
            product=product, field=f"{path}{key}", value=value, reason="expected a number."
        )
    return float(value)


def read_bool(
    body: Mapping[str, Any],
    key: str,
    default: bool,
    *,
    product: str,
    path: str = "",
) -> bool:
    """Read an optional JSON boolean; absent → ``default``."""

    value = body.get(key)
    if value is None:
        return default
    if not isinstance(value, bool):
        raise InvalidTradeFieldError(
            product=product, field=f"{path}{key}", value=value, reason="expected true or false."
        )
    return value


def read_object(
    body: Mapping[str, Any],
    key: str,
    *,
    product: str,
    path: str = "",
) -> Mapping[str, Any]:
    """Read an optional nested JSON object; absent → ``{}``."""

    value = body.get(key)
    if value is None:
        return {}
    if not isinstance(value, Mapping):
        raise InvalidTradeFieldError(
            product=product, field=f"{path}{key}", value=value, reason="expected a JSON object."
        )
    return value


def read_date_list(
    body: Mapping[str, Any],
    key: str,
    *,
    product: str,
    path: str = "",
) -> list[str] | None:
    """Read an optional list of ISO date strings; absent → ``None``."""

    value = body.get(key)
    if value is None:
        return None
    if not isinstance(value, list) or not all(isinstance(v, str) and v for v in value):
        raise InvalidTradeFieldError(
            product=product,
            field=f"{path}{key}",
            value=value,
            reason="expected a list of ISO dates (YYYY-MM-DD).",
        )
    return list(value)


def read_number(
    body: Mapping[str, Any],
    key: str,
    *,
    product: str,
    path: str = "",
    positive: bool = False,
    max_abs: float | None = None,
    unit_hint: str = "",
) -> float:
    """Read a REQUIRED number. Booleans and strings (``"1e7"``, ``"abc"``) are rejected.

    ``positive`` rejects zero and negatives (notionals, face amounts);
    ``max_abs`` rejects magnitudes a decimal-rate field cannot have (a fixed
    rate of ``3.0`` is 300 %, almost always a percent typed where a decimal
    belongs) and the reason says so through ``unit_hint``. Absence is the
    caller's missing-field error, not this one.
    """

    value = body.get(key)
    if isinstance(value, bool) or not isinstance(value, int | float):
        raise InvalidTradeFieldError(
            product=product, field=f"{path}{key}", value=value, reason="expected a number."
        )
    number = float(value)
    if not math.isfinite(number):
        raise InvalidTradeFieldError(
            product=product, field=f"{path}{key}", value=value, reason="expected a finite number."
        )
    if positive and number <= 0:
        raise InvalidTradeFieldError(
            product=product, field=f"{path}{key}", value=value, reason="must be greater than 0."
        )
    if max_abs is not None and abs(number) > max_abs:
        raise InvalidTradeFieldError(
            product=product,
            field=f"{path}{key}",
            value=value,
            reason=f"magnitude above {max_abs:g}{unit_hint}.",
        )
    return number


RATE_UNIT_HINT: Final[str] = "; rates and spreads are decimals (0.03 = 3 %, 0.0025 = 25 bp)"


def read_rate(
    body: Mapping[str, Any],
    key: str,
    default: float | None,
    *,
    product: str,
    path: str = "",
    max_abs: float = 1.0,
) -> float:
    """Read a decimal rate / spread; absent → ``default`` (``None`` = required).

    ``|value| > max_abs`` (100 % by default) is rejected: it is a percent or a
    basis-point figure typed where a decimal belongs.
    """

    if body.get(key) is None:
        if default is None:
            raise InvalidTradeFieldError(
                product=product, field=f"{path}{key}", value=None, reason="is required."
            )
        return default
    return read_number(
        body, key, product=product, path=path, max_abs=max_abs, unit_hint=RATE_UNIT_HINT
    )


def read_date(body: Mapping[str, Any], key: str, *, product: str, path: str = "") -> str:
    """Read a REQUIRED ISO date (``YYYY-MM-DD``); returns it normalised."""

    value = body.get(key)
    if isinstance(value, str):
        try:
            return date.fromisoformat(value.strip()).isoformat()
        except ValueError:
            pass
    raise InvalidTradeFieldError(
        product=product,
        field=f"{path}{key}",
        value=value,
        reason="expected an ISO date (YYYY-MM-DD).",
    )


def read_int(
    body: Mapping[str, Any],
    key: str,
    default: int,
    *,
    product: str,
    path: str = "",
    minimum: int | None = None,
) -> int:
    """Read an optional integer; absent → ``default``. ``1.9``, ``"3d"``, ``true`` are rejected."""

    value = body.get(key)
    if value is None:
        return default
    if (
        isinstance(value, bool)
        or not isinstance(value, int | float)
        or (isinstance(value, float) and not value.is_integer())
    ):
        raise InvalidTradeFieldError(
            product=product, field=f"{path}{key}", value=value, reason="expected an integer."
        )
    result = int(value)
    if minimum is not None and result < minimum:
        raise InvalidTradeFieldError(
            product=product, field=f"{path}{key}", value=value, reason=f"must be >= {minimum}."
        )
    return result


def require_enum(
    body: Mapping[str, Any],
    key: str,
    enum_cls: type,
    *,
    product: str,
    path: str = "",
    allowed: Sequence[str] | None = None,
) -> int:
    """Read a REQUIRED enum field by member name (absent → 422 naming the field)."""

    if body.get(key) is None:
        names = list(allowed) if allowed is not None else enum_member_names(enum_cls)
        raise InvalidTradeFieldError(
            product=product,
            field=f"{path}{key}",
            value=None,
            reason=f"is required; expected one of the {enum_cls.__name__} names.",
            allowed=names,
        )
    return read_enum(body, key, enum_cls, 0, product=product, path=path, allowed=allowed)


def check_dates_ordered(
    start: str, end: str, *, product: str, start_field: str, end_field: str
) -> None:
    """Reject a schedule whose end is not after its start (422 on ``end_field``)."""

    if date.fromisoformat(end) <= date.fromisoformat(start):
        raise InvalidTradeFieldError(
            product=product,
            field=end_field,
            value=end,
            reason=f"must be after {start_field} ({start}).",
        )


def reject_unknown_keys(
    body: Mapping[str, Any],
    allowed: Sequence[str],
    *,
    product: str,
    path: str = "",
) -> None:
    """Reject keys the pricer does not read (a typo must not price silently).

    Keys starting with ``_`` (storage markers) are ignored.
    """

    unknown = sorted(k for k in body if k not in allowed and not str(k).startswith("_"))
    if unknown:
        raise InvalidTradeFieldError(
            product=product,
            field=f"{path}{unknown[0]}",
            value=body.get(unknown[0]),
            reason=(
                f"unknown field{'s' if len(unknown) > 1 else ''} {', '.join(unknown)}: "
                "not read by this pricer."
            ),
            allowed=sorted(allowed),
        )


@dataclass(frozen=True, slots=True)
class ScheduleDefaults:
    """The conventions a product's schedule uses when the body does not state them."""

    calendar: int
    frequency: int
    convention: int
    termination_date_convention: int
    date_generation_rule: int
    end_of_month: bool = False


def read_schedule(
    fields: Mapping[str, Any],
    *,
    effective_date: str,
    termination_date: str,
    defaults: ScheduleDefaults,
    product: str,
    path: str = "",
) -> ScheduleT:
    """Build a ``Schedule`` from the optional convention keys in ``fields``.

    Keys (all optional, engine enum names): ``calendar``, ``frequency``,
    ``convention``, ``termination_date_convention``, ``date_generation_rule``,
    ``end_of_month`` (bool). Each absent key takes the product's default, so a
    body without them builds byte-for-byte the schedule the product always used.
    """

    def _enum(key: str, enum_cls: type, default: int) -> int:
        return read_enum(fields, key, enum_cls, default, product=product, path=path)

    schedule = ScheduleT()
    schedule.effectiveDate = effective_date
    schedule.terminationDate = termination_date
    schedule.calendar = _enum("calendar", Calendar, defaults.calendar)
    schedule.frequency = _enum("frequency", Frequency, defaults.frequency)
    schedule.convention = _enum("convention", BusinessDayConvention, defaults.convention)
    schedule.terminationDateConvention = _enum(
        "termination_date_convention",
        BusinessDayConvention,
        defaults.termination_date_convention,
    )
    schedule.dateGenerationRule = _enum(
        "date_generation_rule", DateGenerationRule, defaults.date_generation_rule
    )
    schedule.endOfMonth = read_bool(
        fields, "end_of_month", defaults.end_of_month, product=product, path=path
    )
    return schedule


def read_yield(
    body: Mapping[str, Any],
    *,
    product: str,
    key: str = "yield",
    day_counter: int = DayCounter.Actual360,
    compounding: int = Compounding.Compounded,
    frequency: int = Frequency.Annual,
) -> YieldT:
    """Build the bond ``Yield`` block from the optional ``yield`` object.

    ``yield: {day_counter, compounding, frequency}`` (engine enum names). The
    defaults are the convention the bond pricers always reported the yield /
    duration / convexity in (Actual360, Compounded, Annual).

    ``compounding`` accepts ``Compounded`` only: the engine always reports the
    Macaulay duration, and QuantLib's ``CashFlows::duration`` requires a
    compounded yield (any other compounding aborts the whole price).
    """

    block = read_object(body, key, product=product)
    path = f"{key}."
    spec = YieldT()
    spec.dayCounter = read_enum(
        block, "day_counter", DayCounter, day_counter, product=product, path=path
    )
    spec.compounding = read_enum(
        block,
        "compounding",
        Compounding,
        compounding,
        product=product,
        path=path,
        allowed=("Compounded",),
    )
    spec.frequency = read_enum(block, "frequency", Frequency, frequency, product=product, path=path)
    return spec


__all__ = [
    "INVALID_TRADE_FIELD_CODE",
    "RATE_UNIT_HINT",
    "InvalidTradeFieldError",
    "ScheduleDefaults",
    "check_dates_ordered",
    "enum_member_names",
    "read_bool",
    "read_date",
    "read_date_list",
    "read_enum",
    "read_float",
    "read_int",
    "read_number",
    "read_object",
    "read_rate",
    "read_schedule",
    "read_yield",
    "reject_unknown_keys",
    "require_enum",
]
