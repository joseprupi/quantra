"""Float-index resolution shared by the products with a floating leg.

A floating leg needs the index it fixes on. The index is taken, in order, from

1. the request (``index``: a reference into ``app.indices`` or an inline
   definition);
2. the saved trade (``pricing.index_id``, ``pricing.index`` or
   ``pricing.indices[0]``);
3. a market object that fixes it unambiguously: the swap index of a
   swaption vol surface (``EUR_SWAP_6M`` → ``EURIBOR_6M``) or the one index
   every rate helper of the forwarding curve fixes on, when that index is one
   of the built-in standard indices.

If none applies the product answers 422: there is no placeholder index. The
derivation in step 3 is reported back in the assembled request (``index``),
so the caller sees which definition priced the leg.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import Any, Protocol
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncEngine

from quantra_common.engine_client._generated.quantra.enums.BusinessDayConvention import (
    BusinessDayConvention,
)
from quantra_common.engine_client._generated.quantra.enums.Calendar import Calendar
from quantra_common.engine_client._generated.quantra.enums.DayCounter import DayCounter
from quantra_common.engine_client._generated.quantra.enums.TimeUnit import TimeUnit
from quantra_orchestrator.pricing._readers import enum_names
from quantra_orchestrator.pricing._translator import (
    _KNOWN_IBOR_INDICES,
    _KNOWN_OVERNIGHT_INDICES,
    _collect_helper_index_ids,
    _split_point,
)


class _IndexModel(Protocol):
    def __init__(
        self,
        *,
        id: UUID | None,
        name: str,
        kind: str,
        currency: str | None,
        calendar: str | None,
        day_counter: str | None,
        body: dict[str, Any],
    ) -> None: ...


_INDEX_KIND_KEYS: tuple[str, ...] = ("kind", "index_type", "indexType", "type")
_INDEX_NAME_KEYS: tuple[str, ...] = ("name", "family_name", "index_name")
_SAVED_INDEX_ID_KEYS: tuple[str, ...] = ("index_id", "indexId")
_SAVED_INDEX_KEYS: tuple[str, ...] = ("index",)
_SAVED_INDICES_KEYS: tuple[str, ...] = ("indices", "swap_indices", "swapIndices")

# The float index of each catalog swap index (vol-surface ``swap_index_id``).
SWAP_INDEX_FLOAT_INDEX: dict[str, str] = {
    "EUR_SWAP_6M": "EURIBOR_6M",
    "EUR_SWAP_3M": "EURIBOR_3M",
}


def _first_str(entry: Mapping[str, Any], keys: Sequence[str]) -> str | None:
    for key in keys:
        value = entry.get(key)
        if isinstance(value, str) and value:
            return value
    return None


def _as_uuid(value: object) -> UUID | None:
    if isinstance(value, UUID):
        return value
    if isinstance(value, str):
        try:
            return UUID(value)
        except ValueError:
            return None
    return None


async def fetch_index_row(
    index_id: UUID, *, owner_uid: str, ro_engine: AsyncEngine
) -> dict[str, Any] | None:
    """Load one live ``app.indices`` row owned by ``owner_uid``, or ``None``."""

    sql = text(
        "SELECT id::text AS id, name, kind, currency, calendar, day_counter, body "
        "FROM app.indices "
        "WHERE id = :index_id AND owner_uid = :owner_uid AND deleted_at IS NULL"
    )
    async with ro_engine.connect() as conn:
        result = await conn.execute(sql, {"index_id": str(index_id), "owner_uid": owner_uid})
        row = result.mappings().one_or_none()
    return dict(row) if row is not None else None


def index_from_row[IndexT: _IndexModel](row: Mapping[str, Any], model: type[IndexT]) -> IndexT:
    raw_body = row.get("body")
    return model(
        id=UUID(str(row["id"])),
        name=str(row["name"]),
        kind=str(row["kind"]),
        currency=row.get("currency"),
        calendar=row.get("calendar"),
        day_counter=row.get("day_counter"),
        body=dict(raw_body) if isinstance(raw_body, Mapping) else {},
    )


def index_from_inline[IndexT: _IndexModel](entry: Mapping[str, Any], model: type[IndexT]) -> IndexT:
    """Project an inline index body (portal ``IndexDef`` or API inline shape)."""

    name = _first_str(entry, _INDEX_NAME_KEYS) or _first_str(entry, ("id", "local_id")) or "index"
    return model(
        id=_as_uuid(entry.get("id")),
        name=name,
        kind=_first_str(entry, _INDEX_KIND_KEYS) or "",
        currency=_first_str(entry, ("currency",)),
        calendar=_first_str(entry, ("calendar",)),
        day_counter=_first_str(entry, ("day_counter", "dayCounter")),
        body=dict(entry),
    )


def index_from_catalog[IndexT: _IndexModel](index_id: str, model: type[IndexT]) -> IndexT | None:
    """The built-in definition of a standard index (``SOFR``, ``EURIBOR_6M``, ...)."""

    overnight = _KNOWN_OVERNIGHT_INDICES.get(index_id)
    if overnight is not None:
        return model(
            id=None,
            name=index_id,
            kind="Overnight",
            currency=overnight.currency,
            calendar=_enum_name(Calendar, overnight.calendar),
            day_counter=_enum_name(DayCounter, overnight.day_counter),
            body={
                "id": index_id,
                "source_name": overnight.name,
                "fixing_days": overnight.fixing_days,
                "tenor": {"n": 1, "unit": "Days"},
                "derived_from": "catalog",
            },
        )
    ibor = _KNOWN_IBOR_INDICES.get(index_id)
    if ibor is not None:
        return model(
            id=None,
            name=index_id,
            kind="Ibor",
            currency=ibor.currency,
            calendar=_enum_name(Calendar, ibor.calendar),
            day_counter=_enum_name(DayCounter, ibor.day_counter),
            body={
                "id": index_id,
                "source_name": ibor.name,
                "fixing_days": ibor.fixing_days,
                "tenor": {"n": ibor.tenor_number, "unit": _enum_name(TimeUnit, ibor.tenor_unit)},
                "business_day_convention": _enum_name(
                    BusinessDayConvention, ibor.business_day_convention
                ),
                "derived_from": "catalog",
            },
        )
    return None


def _enum_name(enum_cls: type, value: int) -> str:
    for name in enum_names(enum_cls):
        if getattr(enum_cls, name) == value:
            return name
    msg = f"{enum_cls.__name__} has no member {value}"
    raise ValueError(msg)


def saved_index_entry(  # noqa: PLR0911 -- one return per accepted shape
    saved: Mapping[str, Any],
) -> tuple[UUID | None, Mapping[str, Any] | None]:
    """``(row id, inline body)`` of the index a saved trade carries, if any."""

    pricing = saved.get("pricing")
    containers: list[Mapping[str, Any]] = [saved]
    if isinstance(pricing, Mapping):
        containers.insert(0, pricing)
    for container in containers:
        for key in _SAVED_INDEX_ID_KEYS:
            row_id = _as_uuid(container.get(key))
            if row_id is not None:
                return row_id, None
    if not isinstance(pricing, Mapping):
        return None, None
    for key in _SAVED_INDEX_KEYS:
        entry = pricing.get(key)
        if isinstance(entry, Mapping):
            nested_id = _as_uuid(entry.get("id"))
            if nested_id is not None and set(entry) <= {"id"}:
                return nested_id, None
            return None, entry
    for key in _SAVED_INDICES_KEYS:
        entries = pricing.get(key)
        if isinstance(entries, list) and entries and isinstance(entries[0], Mapping):
            return None, entries[0]
        if isinstance(entries, Mapping):
            return None, entries
    return None, None


def index_from_curves[IndexT: _IndexModel](
    curves: Sequence[Any], model: type[IndexT]
) -> IndexT | None:
    """The standard index every rate helper of ``curves`` fixes on, if exactly one."""

    try:
        ids = _collect_helper_index_ids(curves)
    except Exception:  # a malformed helper is reported by the translator
        return None
    if len(ids) != 1:
        return None
    return index_from_catalog(ids[0], model)


def curve_has_rate_helpers(curve: Any) -> bool:  # noqa: ANN401 -- any ResolvedCurve
    for raw in getattr(curve, "points", []) or []:
        if isinstance(raw, Mapping):
            kind, _ = _split_point(raw)
            if kind in ("SwapHelper", "OISHelper", "DatedOISHelper"):
                return True
    return False


__all__ = [
    "SWAP_INDEX_FLOAT_INDEX",
    "curve_has_rate_helpers",
    "fetch_index_row",
    "index_from_catalog",
    "index_from_curves",
    "index_from_inline",
    "index_from_row",
    "saved_index_entry",
]
