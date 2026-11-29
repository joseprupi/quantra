"""``POST /v1/curve-preview`` — server-side curve bootstrap preview.

The portal's curve editor previews a curve through this route; quote ids
are resolved here, not in the browser:

1. Accepts the ``{pricing, queries}`` request shape
   (curves with inline rates and/or ``quote_id`` points, unresolved —
   quote ids are resolved on the server).
2. Resolves every ``quote_id`` through the MD client at ``as_of_date``.
3. Translates each curve with the shared :func:`translate_curve` (the same
   code the pricing pipeline uses) and calls the engine's
   ``BootstrapCurves`` RPC.
4. Returns the legacy JSON response shape (``results[].grid_dates`` /
   ``series[].measure`` / ``values`` / ``pillar_dates``) so the portal's
   ``CurveChart`` renders unchanged.

v1 scope (documented, deliberate): the query's ``measures`` are honored;
``grid`` / ``zero`` / ``fwd`` sub-specs ride on engine defaults. Indices the
helpers reference are registered from the known catalogs, or VERBATIM from an
explicit ``pricing.indices[]`` / ``pricing.rates.indices[]`` list (engine
``IndexDef`` shape: ``id`` / ``name`` / ``index_type`` / ``currency`` /
``tenor`` / ``fixing_days`` / ``calendar`` / ``day_counter`` /
``business_day_convention`` / ``end_of_month``) — an explicit def always beats
a catalog guess.

FX arm (engine >= 0.9.0): ``pricing.fx.spots[]`` (engine ``FxSpotSpec`` shape,
``rate`` or an MD ``quote_id`` resolved through the same walker) is forwarded
as ``Pricing.fx`` so curves carrying ``FxSwapHelper`` /
``CrossCcyBasisHelper`` pillars (collateral-adjusted discount curves) preview
through the same translator the pricing path uses.

Inflation arm (inflation half): when ``pricing.inflation_curves`` is
present the request is dispatched to the inflation bootstrap path instead of
the nominal-rates one. It resolves the inflation curve's helper ``quote_id``s
(plus any nominal discount curve's) through the *same* MD walker (invariant
#8), translates the resolved inflation index (body verbatim) + inflation
curve (helper values quote-substituted) with the shared pricing-path
:func:`translate_inflation_index` / :func:`translate_inflation_curve`, and
calls the engine's ``BootstrapInflationCurves`` RPC. The response reuses the
same legacy JSON shape (``results[].grid_dates`` / ``series`` /
``pillar_dates``) so the portal's inflation ``CurveChart`` renders unchanged;
the ``series[].measure`` names are the inflation set (``ZeroRate`` / ``YoYRate``).
The ZCIIS-vs-YYIIS kind is read off the inflation curve spec's ``kind`` field.
"""

from __future__ import annotations

from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from datetime import date
from typing import Any
from uuid import UUID

import flatbuffers
from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, ConfigDict, Field

from quantra_common.auth.context import AuthContext
from quantra_common.engine_client import EngineClient, EngineClientError
from quantra_common.engine_client._generated.quantra.BootstrapCurvesRequest import (
    BootstrapCurvesRequestT,
)
from quantra_common.engine_client._generated.quantra.BootstrapCurvesResponse import (
    BootstrapCurvesResponse,
    BootstrapCurvesResponseT,
)
from quantra_common.engine_client._generated.quantra.BootstrapInflationCurvesRequest import (
    BootstrapInflationCurvesRequestT,
)
from quantra_common.engine_client._generated.quantra.BootstrapInflationCurvesResponse import (
    BootstrapInflationCurvesResponse,
    BootstrapInflationCurvesResponseT,
)
from quantra_common.engine_client._generated.quantra.CurveQuerySpec import CurveQuerySpecT
from quantra_common.engine_client._generated.quantra.DateGrid import DateGrid
from quantra_common.engine_client._generated.quantra.DateGridSpec import DateGridSpecT
from quantra_common.engine_client._generated.quantra.enums.BusinessDayConvention import (
    BusinessDayConvention,
)
from quantra_common.engine_client._generated.quantra.enums.Calendar import Calendar
from quantra_common.engine_client._generated.quantra.enums.InflationCurveMeasure import (
    InflationCurveMeasure,
)
from quantra_common.engine_client._generated.quantra.FxMarketData import FxMarketDataT
from quantra_common.engine_client._generated.quantra.InflationCurveQuerySpec import (
    InflationCurveQuerySpecT,
)
from quantra_common.engine_client._generated.quantra.InflationMarketData import (
    InflationMarketDataT,
)
from quantra_common.engine_client._generated.quantra.Period import PeriodT
from quantra_common.engine_client._generated.quantra.Pricing import PricingT
from quantra_common.engine_client._generated.quantra.RatesMarketData import RatesMarketDataT
from quantra_common.engine_client._generated.quantra.TenorGrid import TenorGridT
from quantra_common.engine_client.rpcs import EngineRpc
from quantra_common.md_client import MdClient, MdClientError
from quantra_orchestrator.auth.dependencies import get_auth_context
from quantra_orchestrator.engine import get_engine_client, map_engine_client_error
from quantra_orchestrator.md import get_md_client, map_md_client_error
from quantra_orchestrator.pricing._translator import (
    CurveTranslationError,
    FxSpotTranslationError,
    IndexRegistrationError,
    InflationIndexTranslationError,
    build_index_registry,
    resolved_curve_id,
    translate_curve,
    translate_fx_spot,
    translate_inflation_curve,
    translate_inflation_index,
)
from quantra_orchestrator.pricing.fixings import resolve_indices_fixings
from quantra_orchestrator.pricing.fx_forward.md_resolution import (
    collect_quote_ids as collect_fx_quote_ids,
)
from quantra_orchestrator.pricing.fx_forward.models import ResolvedFxSpot
from quantra_orchestrator.pricing.swap_ir.md_resolution import collect_quote_ids
from quantra_orchestrator.pricing.swap_ir.models import ResolvedCurve, ResolvedIndex

router = APIRouter(prefix="/v1/curve-preview", tags=["curves:preview"])

_MEASURE_BY_NAME: dict[str, int] = {"DF": 0, "ZERO": 1, "FWD": 2}
_NAME_BY_MEASURE: dict[int, str] = {v: k for k, v in _MEASURE_BY_NAME.items()}
# Inflation series measures (mirrors the engine ``InflationCurveMeasure`` enum).
_INFLATION_MEASURE_BY_NAME: dict[str, int] = {
    "ZeroRate": InflationCurveMeasure.ZeroRate,
    "YoYRate": InflationCurveMeasure.YoYRate,
}
_INFLATION_NAME_BY_MEASURE: dict[int, str] = {v: k for k, v in _INFLATION_MEASURE_BY_NAME.items()}
# The inflation curve spec's ``kind`` → the pricing-path swap-kind discriminator.
_SWAP_KIND_ZERO_COUPON = "zero_coupon"
_SWAP_KIND_YEAR_ON_YEAR = "year_on_year"
_TIME_UNIT_BY_NAME: dict[str, int] = {"Days": 0, "Months": 5, "Weeks": 7, "Years": 8}
# Standard sampling ladder used when the query carries no (usable) grid.
_DEFAULT_TENORS: list[tuple[int, str]] = [
    (1, "Months"),
    (3, "Months"),
    (6, "Months"),
    (1, "Years"),
    (2, "Years"),
    (5, "Years"),
    (10, "Years"),
    (20, "Years"),
    (30, "Years"),
]


def _tenor_grid(raw_grid: dict[str, Any] | None) -> DateGridSpecT:  # noqa: PLR0912
    """Build the REQUIRED ``CurveQuerySpec.grid`` (FB verifier rejects None).

    Accepts ``{grid_type: 'TenorGrid', grid: {tenors: [{n, unit}],
    calendar?, business_day_convention?}}``. No grid (or no tenors) samples
    the standard ladder. Anything the preview cannot honour is a 422 naming
    the field: another grid type, a tenor that is not ``{n: int, unit}``, an
    unknown unit, calendar or convention.
    """

    if raw_grid is None:
        raw_grid = {}
    if not isinstance(raw_grid, dict):
        raise _invalid("queries[].grid must be an object.", "queries[].grid")
    unknown = set(raw_grid) - {"grid_type", "grid"}
    if unknown:
        raise _invalid(f"queries[].grid has unknown key(s): {sorted(unknown)}.", "queries[].grid")
    grid_type = raw_grid.get("grid_type", "TenorGrid")
    if grid_type != "TenorGrid":
        raise _invalid(
            f"queries[].grid.grid_type {grid_type!r} is not supported by the preview "
            "(use TenorGrid).",
            "queries[].grid.grid_type",
            grid_type,
        )
    inner_grid = raw_grid.get("grid") or {}
    if not isinstance(inner_grid, dict):
        raise _invalid("queries[].grid.grid must be an object.", "queries[].grid.grid")
    unknown = set(inner_grid) - {"tenors", "calendar", "business_day_convention"}
    if unknown:
        raise _invalid(
            f"queries[].grid.grid has unknown key(s): {sorted(unknown)}.", "queries[].grid.grid"
        )
    tenors: list[tuple[int, str]] = []
    raw_tenors = inner_grid.get("tenors") or []
    if not isinstance(raw_tenors, list):
        raise _invalid("queries[].grid.grid.tenors must be a list.", "queries[].grid.grid.tenors")
    for item in raw_tenors:
        n = item.get("n") if isinstance(item, dict) else None
        unit = item.get("unit", "Years") if isinstance(item, dict) else None
        if (
            not isinstance(n, int | float)
            or isinstance(n, bool)
            or int(n) != n
            or unit not in _TIME_UNIT_BY_NAME
        ):
            raise _invalid(
                f"tenor {item!r} is not {{n: integer, unit: one of {sorted(_TIME_UNIT_BY_NAME)}}}.",
                "queries[].grid.grid.tenors[]",
                item,
            )
        tenors.append((int(n), str(unit)))
    if not tenors:
        tenors = _DEFAULT_TENORS
    grid = TenorGridT()
    grid.tenors = []
    for n, unit in tenors:
        period = PeriodT()
        period.n = n
        period.unit = _TIME_UNIT_BY_NAME[unit]
        grid.tenors.append(period)
    raw_calendar = inner_grid.get("calendar")
    if raw_calendar not in (None, ""):
        calendar = getattr(Calendar, str(raw_calendar), None)
        if not isinstance(calendar, int):
            raise _invalid(
                f"unknown calendar {raw_calendar!r}.", "queries[].grid.grid.calendar", raw_calendar
            )
        grid.calendar = calendar
    raw_bdc = inner_grid.get("business_day_convention")
    if raw_bdc not in (None, ""):
        convention = getattr(BusinessDayConvention, str(raw_bdc), None)
        if not isinstance(convention, int):
            raise _invalid(
                f"unknown business_day_convention {raw_bdc!r}.",
                "queries[].grid.grid.business_day_convention",
                raw_bdc,
            )
        grid.businessDayConvention = convention
    spec = DateGridSpecT()
    spec.gridType = DateGrid.TenorGrid
    spec.grid = grid
    return spec


_QUERY_KEYS: frozenset[str] = frozenset({"curve_id", "measures", "grid"})


def _query_measures(
    raw_query: Mapping[str, Any], allowed: Mapping[str, int], default: list[str]
) -> list[int]:
    unknown_keys = set(raw_query) - _QUERY_KEYS
    if unknown_keys:
        raise _invalid(f"queries[] has unknown key(s): {sorted(unknown_keys)}.", "queries[]")
    measures = raw_query.get("measures") or default
    if not isinstance(measures, list):
        raise _invalid("queries[].measures must be a list.", "queries[].measures")
    bad = [m for m in measures if not isinstance(m, str) or m not in allowed]
    if bad:
        raise _invalid(
            f"unknown measure(s) {bad!r}; allowed: {sorted(allowed)}.", "queries[].measures", bad
        )
    return [allowed[m] for m in measures]


def _query_curve_id(raw_query: Mapping[str, Any], known: list[str]) -> str:
    curve_id = raw_query.get("curve_id")
    if curve_id in (None, ""):
        return known[0]
    if str(curve_id) not in known:
        raise _invalid(
            f"queries[].curve_id {curve_id!r} is not one of the request's curves {known}.",
            "queries[].curve_id",
            curve_id,
        )
    return str(curve_id)


class CurvePreviewRequest(BaseModel):
    """``{pricing, queries}``; unknown top-level keys are refused."""

    model_config = ConfigDict(extra="forbid")

    pricing: dict[str, Any]
    queries: list[dict[str, Any]] = Field(default_factory=list)


def _invalid(detail: str, field: str, value: object = None) -> HTTPException:
    exc = HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_CONTENT, detail=detail)
    exc.code = "validation_error"  # type: ignore[attr-defined]
    item: dict[str, Any] = {"field": field}
    if value is not None:
        item["value"] = str(value)[:200]
    exc.details = [item]  # type: ignore[attr-defined]
    return exc


_CURVE_IDENTITY_KEYS: frozenset[str] = frozenset({"name", "id", "points", "body"})


def as_resolved_curve(raw: Mapping[str, Any], index: int) -> ResolvedCurve:
    """One inline curve of a tool request, in either accepted shape.

    * the engine / portal shape: ``{id, day_counter, reference_date,
      interpolator, bootstrap_trait, points}``;
    * the entity shape returned by ``GET /v1/curves/{id}``: ``{name,
      day_counter, reference_date, points, body: {interpolator,
      bootstrap_trait, ...}}``.

    The nested ``body`` is flattened (top-level keys win), so both shapes
    describe the same curve. An unparseable ``reference_date`` is a 422.
    Shared by curve preview, the vol tools and the equity-vol routes.
    """

    name = str(raw.get("name") or raw.get("id") or f"curve-{index}")
    reference_date = raw.get("reference_date")
    parsed_ref: date | None = None
    if isinstance(reference_date, date):
        parsed_ref = reference_date
    elif isinstance(reference_date, str) and reference_date:
        try:
            parsed_ref = date.fromisoformat(reference_date[:10])
        except ValueError:
            raise _invalid(
                f"curves[{index}].reference_date {reference_date!r} is not a YYYY-MM-DD date.",
                f"curves[{index}].reference_date",
                reference_date,
            ) from None
    nested = raw.get("body")
    body: dict[str, Any] = dict(nested) if isinstance(nested, Mapping) else {}
    body.update({k: v for k, v in raw.items() if k not in _CURVE_IDENTITY_KEYS})
    points = raw.get("points")
    return ResolvedCurve(
        name=name,
        currency=raw.get("currency") if isinstance(raw.get("currency"), str) else None,
        day_counter=raw.get("day_counter") if isinstance(raw.get("day_counter"), str) else None,
        helper_kind=raw.get("helper_kind") if isinstance(raw.get("helper_kind"), str) else None,
        reference_date=parsed_ref,
        points=list(points) if isinstance(points, list) else [],
        body=body,
    )


def _decode(value: object) -> object:
    return value.decode() if isinstance(value, (bytes, bytearray)) else value


def _dedup_resolved_curves(curves: Iterable[ResolvedCurve]) -> list[ResolvedCurve]:
    """Drop repeated curve ids, first-wins.

    Engine 0.5.0 (#119) rejects duplicate ids in ``rates.curves``; engines
    <= 0.2.0 silently kept the first. A preview payload repeating a curve
    (e.g. the same discount curve listed twice) keeps the old semantics.
    """

    seen: set[str] = set()
    out: list[ResolvedCurve] = []
    for curve in curves:
        curve_id = resolved_curve_id(curve)
        if curve_id in seen:
            continue
        seen.add(curve_id)
        out.append(curve)
    return out


def _as_resolved_index(raw: Mapping[str, Any], position: int) -> ResolvedIndex:
    """Project one engine-shaped ``IndexDef`` dict (``pricing.indices[]``) verbatim.

    The engine-facing id is the dict's ``id`` (the name the curve helpers
    reference); ``index_type`` / ``kind`` selects Ibor vs Overnight; every
    convention is read off the dict by the shared :func:`translate_index`.
    """

    index_id = str(raw.get("id") or raw.get("name") or f"index-{position}")
    kind = raw.get("kind") or raw.get("index_type") or raw.get("indexType") or "IborIndex"
    body = dict(raw)
    body.setdefault("name", raw.get("name") or index_id)
    return ResolvedIndex(
        name=index_id,
        kind=str(kind),
        currency=raw.get("currency") if isinstance(raw.get("currency"), str) else None,
        calendar=raw.get("calendar") if isinstance(raw.get("calendar"), str) else None,
        day_counter=(raw.get("day_counter") if isinstance(raw.get("day_counter"), str) else None),
        body=body,
    )


def _explicit_preview_indices(pricing_in: Mapping[str, Any]) -> list[ResolvedIndex]:
    """Collect ``pricing.indices[]`` / ``pricing.rates.indices[]`` (engine shape)."""

    raw_lists: list[Any] = [pricing_in.get("indices")]
    rates = pricing_in.get("rates")
    if isinstance(rates, Mapping):
        raw_lists.append(rates.get("indices"))
    out: list[ResolvedIndex] = []
    for raw_list in raw_lists:
        if not isinstance(raw_list, list):
            continue
        for position, raw in enumerate(raw_list):
            if isinstance(raw, Mapping):
                out.append(_as_resolved_index(raw, position))
    return out


def _as_resolved_fx_spot(raw: Mapping[str, Any], position: int) -> ResolvedFxSpot:
    """Project one engine-shaped ``FxSpotSpec`` dict (``pricing.fx.spots[]``)."""

    calendars = raw.get("settlement_calendars")
    spot_days = raw.get("spot_days")
    return ResolvedFxSpot(
        name=str(raw.get("id") or raw.get("name") or f"fx-spot-{position}"),
        base_currency=str(raw.get("base_currency") or ""),
        quote_currency=str(raw.get("quote_currency") or ""),
        rate=(
            float(raw["rate"])
            if isinstance(raw.get("rate"), (int, float)) and not isinstance(raw.get("rate"), bool)
            else None
        ),
        quote_id=raw.get("quote_id") if isinstance(raw.get("quote_id"), str) else None,
        spot_days=int(spot_days)
        if isinstance(spot_days, int) and not isinstance(spot_days, bool)
        else -1,
        settlement_calendars=[str(c) for c in calendars] if isinstance(calendars, list) else [],
        business_day_convention=str(raw.get("business_day_convention") or ""),
    )


def _preview_fx_spots(pricing_in: Mapping[str, Any]) -> list[ResolvedFxSpot]:
    fx = pricing_in.get("fx")
    if not isinstance(fx, Mapping):
        return []
    raw_spots = fx.get("spots")
    if not isinstance(raw_spots, list):
        return []
    return [
        _as_resolved_fx_spot(raw, i) for i, raw in enumerate(raw_spots) if isinstance(raw, Mapping)
    ]


def _build_preview_indices(
    curves: list[ResolvedCurve], explicit: list[ResolvedIndex] | None = None
) -> list[Any]:
    """Register every index the curve helpers reference, as pricing does.

    Uses the pricing path's :func:`build_index_registry`: ``pricing.indices[]``
    first (matched on id, name or market id), then the built-in standard
    indices; an unknown reference, or an explicit index that cannot be
    translated, is a 422 naming it.
    """

    try:
        return list(build_index_registry(curves, explicit=explicit or ()))
    except IndexRegistrationError as exc:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail=str(exc),
        ) from exc


@router.post(
    "",
    summary="Bootstrap curves for preview (resolves quote ids server-side)",
    responses={
        401: {"description": "Missing or invalid credentials."},
        422: {"description": "Unresolvable quote ids or untranslatable curve points."},
        502: {"description": "Engine failure."},
        503: {"description": "MD service or engine unavailable."},
    },
)
async def preview_curves(
    payload: CurvePreviewRequest,
    ctx: AuthContext = Depends(get_auth_context),
    md_client: MdClient = Depends(get_md_client),
    engine_client: EngineClient = Depends(get_engine_client),
) -> dict[str, Any]:
    pricing_in = payload.pricing or {}
    as_of_raw = str(pricing_in.get("as_of_date") or "")
    if not as_of_raw:
        raise _invalid(
            "pricing.as_of_date is required (the date quotes are resolved and the "
            "curves are anchored at).",
            "pricing.as_of_date",
        )
    try:
        as_of = date.fromisoformat(as_of_raw[:10])
    except ValueError:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail=f"Invalid pricing.as_of_date: {as_of_raw!r}.",
        ) from None

    # Inflation arm (inflation half): a request carrying ``inflation_curves``
    # bootstraps an inflation term structure, not a nominal-rates one.
    if pricing_in.get("inflation_curves"):
        return await _preview_inflation_curves(payload, pricing_in, as_of, md_client, engine_client)

    curves = _dedup_resolved_curves(
        as_resolved_curve(raw, i)
        for i, raw in enumerate(pricing_in.get("curves") or [])
        if isinstance(raw, dict)
    )
    if not curves:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail="pricing.curves must contain at least one curve.",
        )

    fx_spots = _preview_fx_spots(pricing_in)

    # 1. Resolve quote ids via MD (server-side only) — curve
    #    points AND FX spot ``quote_id``s through the same walker.
    quote_ids = collect_fx_quote_ids(curves, fx_spots)
    quote_map = await _resolve_quote_map(quote_ids, as_of, md_client, label="quote")

    # 2. Translate curves (+ FX spots) with the shared pricing-path translator.
    term_structures, fx_spot_specs = _translate_preview_inputs(curves, fx_spots, quote_map, as_of)

    # 3. Assemble + call the engine.
    pricing = PricingT()
    pricing.asOfDate = as_of.isoformat()
    rates = RatesMarketDataT()
    rates.curves = term_structures
    explicit_indices = await resolve_indices_fixings(
        _explicit_preview_indices(pricing_in), as_of=as_of, md_client=md_client
    )
    rates.indices = _build_preview_indices(curves, explicit_indices)
    pricing.rates = rates
    if fx_spot_specs:
        fx = FxMarketDataT()
        fx.spots = fx_spot_specs
        pricing.fx = fx

    queries: list[CurveQuerySpecT] = []
    curve_ids = [resolved_curve_id(c) for c in curves]
    for raw_query in payload.queries or [{}]:
        spec = CurveQuerySpecT()
        spec.curveId = _query_curve_id(raw_query, curve_ids)
        spec.measures = _query_measures(raw_query, _MEASURE_BY_NAME, ["DF", "ZERO", "FWD"])
        spec.grid = _tenor_grid(raw_query.get("grid"))
        queries.append(spec)

    request = BootstrapCurvesRequestT()
    request.pricing = pricing
    request.queries = queries
    builder = flatbuffers.Builder(2048)
    # ForceDefaults: the engine requires every set field explicit on the wire;
    # zero-default enums/scalars (e.g. Frequency.Annual == 0) must not be omitted.
    builder.ForceDefaults(True)
    builder.Finish(request.Pack(builder))

    try:
        response_bytes = await engine_client.call(
            EngineRpc.BOOTSTRAP_CURVES, bytes(builder.Output())
        )
    except EngineClientError as exc:
        raise map_engine_client_error(exc) from exc

    # 4. Decode → the legacy JSON shape CurveChart consumes.
    return _decode_response(response_bytes)


def _translate_preview_inputs(
    curves: list[ResolvedCurve],
    fx_spots: list[ResolvedFxSpot],
    quote_map: dict[str, float],
    as_of: date,
) -> tuple[list[Any], list[Any]]:
    """Translate curves + FX spots (shared pricing-path translator); 422 on failure."""

    missing_quotes: list[str] = []
    try:
        term_structures = [
            translate_curve(
                curve,
                quote_map,
                default_reference_date=as_of.isoformat(),
                missing_quotes=missing_quotes,
            )
            for curve in curves
        ]
        fx_spot_specs = [
            translate_fx_spot(spot, quote_map, missing_quotes=missing_quotes) for spot in fx_spots
        ]
    except CurveTranslationError as exc:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail=f"Curve translation failed: {exc.reason}",
        ) from exc
    except FxSpotTranslationError as exc:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail=f"FX spot translation failed: {exc.reason}",
        ) from exc
    if missing_quotes:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail="Unresolved quote id(s): " + ", ".join(sorted(set(missing_quotes))[:10]),
        )
    return term_structures, fx_spot_specs


def _decode_response(response_bytes: bytes) -> dict[str, Any]:
    decoded = BootstrapCurvesResponseT.InitFromObj(
        BootstrapCurvesResponse.GetRootAs(bytearray(response_bytes), 0)
    )
    results: list[dict[str, Any]] = []
    for result in decoded.results or []:
        error = result.error
        results.append(
            {
                "id": _decode(result.id),
                "reference_date": _decode(result.referenceDate),
                "grid_dates": [_decode(d) for d in (result.gridDates or [])],
                "pillar_dates": [_decode(d) for d in (result.pillarDates or [])],
                "series": [
                    {
                        "measure": _NAME_BY_MEASURE.get(int(series.measure), "DF"),
                        "values": [float(v) for v in (series.values or [])],
                    }
                    for series in (result.series or [])
                ],
                "error": (
                    {
                        "error_message": _decode(getattr(error, "errorMessage", None)),
                    }
                    if error is not None
                    else None
                ),
            }
        )
    return {"results": results}


async def _resolve_quote_map(
    quote_ids: list[str],
    as_of: date,
    md_client: MdClient,
    *,
    label: str,
) -> dict[str, float]:
    """Resolve every ``quote_id`` to a value via the MD walker (resolved server-side).

    Shared by the nominal and inflation arms: a single batched
    ``resolve_quotes`` call, a batched 422 on any miss, and the MD
    client's MD error envelope bubbled on transport failure.
    """

    if not quote_ids:
        return {}
    try:
        resolved = await md_client.resolve_quotes(quote_ids, as_of)
    except MdClientError as exc:
        raise map_md_client_error(exc, canonical_id=quote_ids[0], as_of=as_of.isoformat()) from exc
    misses = [r.canonical_id for r in resolved if not r.found or r.value is None]
    if misses:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail=(
                f"Could not resolve {len(misses)} {label} id(s) at "
                f"{as_of.isoformat()}: " + ", ".join(sorted(misses)[:10])
            ),
        )
    return {r.canonical_id: float(r.value) for r in resolved if r.value is not None}


# ---------------------------------------------------------------------------
# Inflation arm (inflation half)
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class _ResolvedInflationIndex:
    """Lightweight ``ResolvedInflationIndexLike`` for :func:`translate_inflation_index`.

    The inflation index bypasses MD: its body (family / conventions /
    historical CPI fixings) is consumed verbatim. Built from the portal's
    inflation-index spec — accepted flat (``buildInflationIndexSpec`` shape) or
    nested under a ``body`` key.
    """

    index_id: str
    name: str
    currency: str | None
    day_counter: str | None
    body: Mapping[str, Any]
    id: UUID | None = None


@dataclass(frozen=True)
class _ResolvedInflationCurve:
    """Lightweight ``ResolvedCurveLike`` for :func:`translate_inflation_curve`.

    Unlike the nominal :class:`ResolvedCurve` (whose body keeps only a handful
    of keys) the inflation translator reads calendar / BDC / interpolator /
    bootstrap-accuracy / allow-extrapolation off the body, so the whole spec
    dict rides through as the body.
    """

    name: str
    day_counter: str | None
    reference_date: date | None
    points: list[Mapping[str, Any]]
    body: Mapping[str, Any]
    id: UUID | None = None


def _as_resolved_inflation_index(raw: Mapping[str, Any]) -> _ResolvedInflationIndex:
    nested = raw.get("body")
    body: Mapping[str, Any] = nested if isinstance(nested, Mapping) else raw
    index_id = str(
        raw.get("index_id") or raw.get("id") or body.get("index_id") or body.get("id") or ""
    )
    name = str(raw.get("name") or body.get("family_name") or body.get("familyName") or index_id)
    currency = raw.get("currency") or body.get("currency")
    day_counter = raw.get("day_counter") or body.get("day_counter")
    return _ResolvedInflationIndex(
        index_id=index_id,
        name=name,
        currency=currency if isinstance(currency, str) else None,
        day_counter=day_counter if isinstance(day_counter, str) else None,
        body=body,
    )


def _as_resolved_inflation_curve(raw: Mapping[str, Any], index: int) -> _ResolvedInflationCurve:
    name = str(raw.get("id") or raw.get("name") or f"inflation-curve-{index}")
    reference_date = raw.get("reference_date")
    parsed_ref: date | None = None
    if isinstance(reference_date, str) and reference_date:
        try:
            parsed_ref = date.fromisoformat(reference_date[:10])
        except ValueError:
            parsed_ref = None
    points = [p for p in (raw.get("points") or []) if isinstance(p, Mapping)]
    return _ResolvedInflationCurve(
        name=name,
        day_counter=raw.get("day_counter") if isinstance(raw.get("day_counter"), str) else None,
        reference_date=parsed_ref,
        points=points,
        body=raw,
    )


def _swap_kind_of(raw_curve: Mapping[str, Any]) -> str:
    kind = str(raw_curve.get("kind") or "").strip()
    return _SWAP_KIND_YEAR_ON_YEAR if kind == "YoYInflation" else _SWAP_KIND_ZERO_COUPON


async def _preview_inflation_curves(
    payload: CurvePreviewRequest,
    pricing_in: dict[str, Any],
    as_of: date,
    md_client: MdClient,
    engine_client: EngineClient,
) -> dict[str, Any]:
    raw_inflation = [c for c in (pricing_in.get("inflation_curves") or []) if isinstance(c, dict)]
    if not raw_inflation:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail="pricing.inflation_curves must contain at least one curve.",
        )
    raw_indices = [i for i in (pricing_in.get("inflation_indices") or []) if isinstance(i, dict)]
    if not raw_indices:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail="pricing.inflation_indices must contain the inflation index.",
        )

    # Optional nominal discount curve(s): a ZCIIS zero curve bootstraps without
    # one, but a YYIIS curve (and a ZCIIS whose helpers discount past the front
    # node) needs the nominal term structure. They are resolved through
    # the same MD walker as the inflation helpers.
    nominal_curves = _dedup_resolved_curves(
        as_resolved_curve(raw, i)
        for i, raw in enumerate(pricing_in.get("curves") or [])
        if isinstance(raw, dict)
    )
    inflation_curves = [_as_resolved_inflation_curve(raw, i) for i, raw in enumerate(raw_inflation)]
    swap_kind = _swap_kind_of(raw_inflation[0])
    resolved_index = _as_resolved_inflation_index(raw_indices[0])
    if not resolved_index.index_id:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail="pricing.inflation_indices[0] is missing an ``id`` / ``index_id``.",
        )

    # 1. Resolve every quote id across the nominal + inflation curves in ONE
    #    batched MD call (server-side only). Both curve shapes
    #    expose ``.points``, which is all the walker reads.
    curves_for_quotes: list[Any] = [*nominal_curves, *inflation_curves]
    quote_ids = collect_quote_ids(curves_for_quotes)
    quote_map = await _resolve_quote_map(quote_ids, as_of, md_client, label="inflation quote")

    # 2. Translate nominal curves (if any) + the inflation index + curve with the
    #    shared pricing-path translators.
    missing_quotes: list[str] = []
    nominal_id = nominal_curves[0].name if nominal_curves else None
    index_id = str(raw_inflation[0].get("index_id") or resolved_index.index_id)
    discount_curve_id = str(raw_inflation[0].get("discount_curve_id") or nominal_id or "")
    try:
        term_structures = [
            translate_curve(
                curve,
                quote_map,
                default_reference_date=as_of.isoformat(),
                missing_quotes=missing_quotes,
            )
            for curve in nominal_curves
        ]
        inflation_index_spec = translate_inflation_index(resolved_index, swap_kind=swap_kind)
        inflation_curve_specs = [
            translate_inflation_curve(
                curve,
                quote_map,
                swap_kind=swap_kind,
                index_id=index_id,
                discount_curve_id=discount_curve_id,
                nominal_curve_id=discount_curve_id,
                default_reference_date=as_of.isoformat(),
                missing_quotes=missing_quotes,
            )
            for curve in inflation_curves
        ]
    except (CurveTranslationError, InflationIndexTranslationError) as exc:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail=f"Inflation curve translation failed: {exc.reason}",
        ) from exc
    if missing_quotes:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail="Unresolved quote id(s): " + ", ".join(sorted(set(missing_quotes))[:10]),
        )

    # 3. Assemble the ``Pricing`` graph + call the engine.
    pricing = PricingT()
    pricing.asOfDate = as_of.isoformat()
    rates = RatesMarketDataT()
    rates.curves = term_structures
    rates.indices = _build_preview_indices(nominal_curves) if nominal_curves else []
    pricing.rates = rates
    inflation = InflationMarketDataT()
    inflation.inflationIndices = [inflation_index_spec]
    inflation.inflationCurves = inflation_curve_specs
    pricing.inflation = inflation

    request = BootstrapInflationCurvesRequestT()
    request.pricing = pricing
    request.queries = _build_inflation_queries(
        payload.queries, default_curve_id=inflation_curves[0].name, swap_kind=swap_kind
    )
    builder = flatbuffers.Builder(2048)
    # ForceDefaults: the engine requires every set field explicit on the wire;
    # zero-default enums/scalars (e.g. Frequency.Annual == 0) must not be omitted.
    builder.ForceDefaults(True)
    builder.Finish(request.Pack(builder))

    try:
        response_bytes = await engine_client.call(
            EngineRpc.BOOTSTRAP_INFLATION_CURVES, bytes(builder.Output())
        )
    except EngineClientError as exc:
        raise map_engine_client_error(exc) from exc

    return _decode_inflation_response(response_bytes)


def _build_inflation_queries(
    raw_queries: list[dict[str, Any]],
    *,
    default_curve_id: str,
    swap_kind: str,
) -> list[InflationCurveQuerySpecT]:
    """Map the portal's inflation ``queries`` to ``InflationCurveQuerySpec``s.

    ``measures`` default to the swap-kind's natural series (``ZeroRate`` for
    ZCIIS, ``YoYRate`` for YYIIS); the grid reuses the shared ``_tenor_grid``.
    """

    default_measure = "YoYRate" if swap_kind == _SWAP_KIND_YEAR_ON_YEAR else "ZeroRate"
    queries: list[InflationCurveQuerySpecT] = []
    for raw_query in raw_queries or [{}]:
        spec = InflationCurveQuerySpecT()
        spec.curveId = str(raw_query.get("curve_id") or default_curve_id)
        spec.measures = _query_measures(raw_query, _INFLATION_MEASURE_BY_NAME, [default_measure])
        spec.grid = _tenor_grid(raw_query.get("grid"))
        queries.append(spec)
    return queries


def _decode_inflation_response(response_bytes: bytes) -> dict[str, Any]:
    decoded = BootstrapInflationCurvesResponseT.InitFromObj(
        BootstrapInflationCurvesResponse.GetRootAs(bytearray(response_bytes), 0)
    )
    results: list[dict[str, Any]] = []
    for result in decoded.results or []:
        error = result.error
        results.append(
            {
                "id": _decode(result.id),
                "reference_date": _decode(result.referenceDate),
                "grid_dates": [_decode(d) for d in (result.gridDates or [])],
                "pillar_dates": [_decode(d) for d in (result.pillarDates or [])],
                "series": [
                    {
                        "measure": _INFLATION_NAME_BY_MEASURE.get(int(series.measure), "ZeroRate"),
                        "values": [float(v) for v in (series.values or [])],
                    }
                    for series in (result.series or [])
                ],
                "error": (
                    {
                        "error_message": _decode(getattr(error, "errorMessage", None)),
                    }
                    if error is not None
                    else None
                ),
            }
        )
    return {"results": results}


__all__ = ["router"]
