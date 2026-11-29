"""Discount factors of a saved curve, exactly as the engine reads them.

``POST /v1/option-sheets/generate`` prices a synthetic sheet on a curve entity
(``discount_curve_id``). The discount factors must be the ones every other
route sees for that curve, so this module takes the platform's own path:

1. the ``app.curves`` row (owner-scoped, live) in the inline shape the
   equity-vol routes use (engine id = the curve uuid);
2. :func:`quantra_orchestrator.api.vol_tools._resolve_pricing` — the same
   server-side quote resolution (MD at the curve's reference date) and shared
   pricing translator the forwards / calibration routes run;
3. the engine's ``BootstrapCurves`` with a daily ``RangeGrid`` (NullCalendar,
   every calendar day from the reference date to the horizon), so every
   expiry the generator lists is a node of the returned DF series: no
   interpolation on our side.

The result is a :class:`CurveDiscounts` (dates + DFs) the generator turns into
per-expiry zero rates and a QuantLib ``DiscountCurve``.
"""

from __future__ import annotations

import datetime as _dt
from dataclasses import dataclass
from typing import Any, Final
from uuid import UUID

import flatbuffers
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncEngine

from quantra_common.engine_client import EngineClient, EngineClientError
from quantra_common.engine_client._generated.quantra.BootstrapCurvesRequest import (
    BootstrapCurvesRequestT,
)
from quantra_common.engine_client._generated.quantra.BootstrapCurvesResponse import (
    BootstrapCurvesResponse,
    BootstrapCurvesResponseT,
)
from quantra_common.engine_client._generated.quantra.CurveQuerySpec import CurveQuerySpecT
from quantra_common.engine_client._generated.quantra.DateGrid import DateGrid
from quantra_common.engine_client._generated.quantra.DateGridSpec import DateGridSpecT
from quantra_common.engine_client._generated.quantra.enums.BusinessDayConvention import (
    BusinessDayConvention,
)
from quantra_common.engine_client._generated.quantra.enums.Calendar import Calendar
from quantra_common.engine_client._generated.quantra.enums.TimeUnit import TimeUnit
from quantra_common.engine_client._generated.quantra.RangeGrid import RangeGridT
from quantra_common.engine_client.rpcs import EngineRpc
from quantra_common.md_client import MdClient
from quantra_orchestrator.engine import map_engine_client_error

#: ``CurveQuerySpec.measures`` value of the discount factor (engine enum ``DF``).
_MEASURE_DF: Final[int] = 0


class CurveLookupError(LookupError):
    """The curve is missing / not owned / soft-deleted."""


class CurveDiscountsError(ValueError):
    """The curve cannot give discount factors (no reference date, engine error, ...)."""

    def __init__(self, reason: str, details: list[dict[str, Any]] | None = None) -> None:
        super().__init__(reason)
        self.reason = reason
        self.details = details or []


@dataclass(frozen=True)
class CurveRow:
    """The ``app.curves`` columns the sheet routes need."""

    id: str
    name: str
    currency: str | None
    reference_date: _dt.date | None
    inline: dict[str, Any]  # the inline curve dict the vol-tool translator reads


@dataclass(frozen=True)
class CurveDiscounts:
    """Discount factors of one curve on a daily grid starting at its reference date."""

    curve_id: str
    curve_name: str
    reference_date: _dt.date
    dates: tuple[_dt.date, ...]
    discount_factors: tuple[float, ...]

    def df(self, d: _dt.date) -> float:
        """The DF at a grid date (every calendar day up to the horizon is a node)."""

        index = (d - self.reference_date).days
        if index < 0 or index >= len(self.dates) or self.dates[index] != d:
            msg = f"{d.isoformat()} is not on the curve's daily grid"
            raise KeyError(msg)
        return self.discount_factors[index]


async def load_curve_row(ro_engine: AsyncEngine, *, owner_uid: str, curve_id: UUID) -> CurveRow:
    """The live, owned curve row (raises :class:`CurveLookupError` otherwise)."""

    sql = text(
        "SELECT id::text AS id, name, currency, day_counter, helper_kind, "
        "reference_date, points, body FROM app.curves "
        "WHERE id = :id AND owner_uid = :owner AND deleted_at IS NULL"
    )
    async with ro_engine.connect() as conn:
        row = (
            (await conn.execute(sql, {"id": str(curve_id), "owner": owner_uid}))
            .mappings()
            .one_or_none()
        )
    if row is None:
        raise CurveLookupError(str(curve_id))
    body = row["body"] if isinstance(row["body"], dict) else {}
    reference = row["reference_date"]
    inline = {
        **body,
        "name": str(row["id"]),
        "currency": row["currency"],
        "day_counter": row["day_counter"],
        "helper_kind": row["helper_kind"],
        "reference_date": reference.isoformat() if reference is not None else None,
        "points": list(row["points"] or []),
    }
    return CurveRow(
        id=str(row["id"]),
        name=str(row["name"]),
        currency=row["currency"],
        reference_date=reference,
        inline=inline,
    )


def _range_grid(start: _dt.date, end: _dt.date) -> DateGridSpecT:
    grid = RangeGridT()
    grid.startDate = start.isoformat()
    grid.endDate = end.isoformat()
    grid.stepNumber = 1
    grid.stepTimeUnit = TimeUnit.Days
    grid.businessDaysOnly = False
    grid.calendar = Calendar.NullCalendar
    grid.businessDayConvention = BusinessDayConvention.Unadjusted
    spec = DateGridSpecT()
    spec.gridType = DateGrid.RangeGrid
    spec.grid = grid
    return spec


def _decode(value: object) -> str:
    return value.decode() if isinstance(value, (bytes, bytearray)) else str(value)


async def curve_discounts(
    curve: CurveRow,
    *,
    horizon: _dt.date,
    md_client: MdClient,
    engine_client: EngineClient,
) -> CurveDiscounts:
    """DFs of ``curve`` on every calendar day from its reference date to ``horizon``."""

    # Imported here: the vol-tool module imports the API layer (routers) and
    # this module is imported by the sheets package at app start-up.
    from quantra_orchestrator.api.vol_tools import _resolve_pricing  # noqa: PLC0415
    from quantra_orchestrator.api.vol_tools_models import PricingInput  # noqa: PLC0415

    reference = curve.reference_date
    if reference is None:
        msg = f"Curve {curve.name!r} has no reference_date: a sheet is dated at it."
        raise CurveDiscountsError(msg, [{"curve_id": curve.id, "rule": "no_reference_date"}])
    pricing = await _resolve_pricing(
        PricingInput(as_of_date=reference.isoformat(), curves=[curve.inline]),
        md_client=md_client,
    )
    query = CurveQuerySpecT()
    query.curveId = curve.id
    query.measures = [_MEASURE_DF]
    query.grid = _range_grid(reference, horizon)
    request = BootstrapCurvesRequestT()
    request.pricing = pricing
    request.queries = [query]
    builder = flatbuffers.Builder(4096)
    builder.ForceDefaults(True)
    builder.Finish(request.Pack(builder))
    try:
        raw = await engine_client.call(EngineRpc.BOOTSTRAP_CURVES, bytes(builder.Output()))
    except EngineClientError as exc:
        raise map_engine_client_error(exc) from exc
    decoded = BootstrapCurvesResponseT.InitFromObj(
        BootstrapCurvesResponse.GetRootAs(bytearray(raw), 0)
    )
    results = decoded.results or []
    if not results:
        msg = f"The engine returned no curve for {curve.name!r}."
        raise CurveDiscountsError(msg, [{"curve_id": curve.id}])
    result = results[0]
    if result.error is not None:
        message = _decode(getattr(result.error, "errorMessage", "") or "")
        msg = f"The engine could not build curve {curve.name!r}: {message}"
        raise CurveDiscountsError(msg, [{"curve_id": curve.id, "engine_error": message}])
    dates = tuple(_dt.date.fromisoformat(_decode(d)[:10]) for d in (result.gridDates or []))
    values: list[float] = []
    for series in result.series or []:
        if int(series.measure) == _MEASURE_DF:
            values = [float(v) for v in (series.values or [])]
    expected = (horizon - reference).days + 1
    if (
        len(dates) != expected
        or len(values) != len(dates)
        or dates[0] != reference
        or any((d - reference).days != i for i, d in enumerate(dates))
    ):
        msg = (
            f"The engine's daily grid for {curve.name!r} is not every calendar day "
            f"{reference.isoformat()}..{horizon.isoformat()} ({len(dates)} dates, "
            f"{len(values)} DFs, expected {expected})."
        )
        raise CurveDiscountsError(msg, [{"curve_id": curve.id}])
    return CurveDiscounts(
        curve_id=curve.id,
        curve_name=curve.name,
        reference_date=reference,
        dates=dates,
        discount_factors=tuple(values),
    )


__all__ = [
    "CurveDiscounts",
    "CurveDiscountsError",
    "CurveLookupError",
    "CurveRow",
    "curve_discounts",
    "load_curve_row",
]
