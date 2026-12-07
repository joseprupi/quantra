"""Load, resolve, build and price: the work behind the two commodity routes.

* Stored entities are read through :class:`CrudRepository` (owner scope; a
  missing / deleted / foreign row is the route's typed 404).
* Rate curves (leg discounting, multi-period average quotes) are translated by
  the shared translator exactly like every pricing route: stored curves by id
  (wire id = the ``app.curves`` id), inline curves in the engine or entity
  shape (wire id = their ``id`` / ``name``), quote ids resolved from market
  data at the as-of date.
* As-of rule: a commodity curve and a spot price carry explicit dates (months,
  last trading dates, forward dates, fixings), so like a dated value curve they
  price only on their own ``as_of_date``; another as-of is
  ``pricing_as_of_mismatch`` (422) naming the entity and both dates.
* Currency: a label; a curve or spot price whose currency differs from the
  currency of the discount curve it is used with (when that curve has one) is
  ``commodity_currency_mismatch``; so is a basis curve whose base is quoted in
  another currency.
* Basis curves: the base (a stored curve by id, or an inline curve by contract
  id) and its own base, ... are loaded and built in the same
  ``BuildCommodityCurves`` call, bases first (:func:`with_bases`); every one
  is dated the build's as-of date.
* Spot prices with points to build (no price) or average quotes are built in
  the same call (a ``spot`` entry) before a swap prices on them. A basis spot
  price (engine 0.17.0-commodities.4) brings its base spot price(s) into the
  same call (:func:`with_spot_bases`).
* A swap is priced in ONE ``PriceCommoditySwap`` call (engine
  0.17.0-commodities.4): its curves and the spot prices to build go in
  ``pricing.commodity.curve_builds``; the response adds ``quote_deltas`` and
  the build summaries (:func:`enrich_quote_deltas`).
"""

from __future__ import annotations

import time
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
from datetime import date
from typing import Any
from uuid import UUID

from fastapi import HTTPException
from sqlalchemy.ext.asyncio import AsyncEngine

from quantra_common.engine_client import EngineClient, EngineClientError, EngineRpc
from quantra_common.engine_client._generated.quantra.Pricing import PricingT
from quantra_common.engine_client.errors import EngineRpcError
from quantra_common.engine_client.fb_json import decode, pack
from quantra_common.md_client import MdClient, MdClientError
from quantra_orchestrator.api.curve_preview import as_resolved_curve
from quantra_orchestrator.commodities import engine_map, quotes
from quantra_orchestrator.commodities import errors as cerr
from quantra_orchestrator.commodities.schemas import (
    CommodityCurveBody,
    CommoditySwapLeg,
    CommoditySwapTrade,
    FuturesPrice,
    ResolvedPriceQuote,
    SpotPrice,
    SpotPriceBody,
)
from quantra_orchestrator.data.errors import NotFoundError
from quantra_orchestrator.data.repository import CrudRepository, EntitySpec
from quantra_orchestrator.data.specs import (
    COMMODITY_CURVES_SPEC,
    COMMODITY_SPOT_PRICES_SPEC,
    COMMODITY_SWAPS_SPEC,
    CURVES_SPEC,
)
from quantra_orchestrator.engine import map_engine_client_error
from quantra_orchestrator.md import map_md_client_error
from quantra_orchestrator.pricing._translator import (
    AsOfMismatchError,
    ResolvedMarketData,
    TranslationError,
    build_pricing_from_resolved,
    resolved_curve_id,
)
from quantra_orchestrator.pricing.errors import (
    as_of_mismatch_error,
    map_generic_translation_error,
)
from quantra_orchestrator.pricing.swap_ir.md_resolution import collect_quote_ids
from quantra_orchestrator.pricing.swap_ir.models import ResolvedQuoteValue
from quantra_orchestrator.tracing import (
    STAGE_ENGINE_REQUEST,
    TraceRecorder,
    elapsed_ms,
    record_engine_error,
    record_engine_response,
)

# ---------------------------------------------------------------------------
# Loading
# ---------------------------------------------------------------------------


async def _get(
    spec: EntitySpec, ro_engine: AsyncEngine, owner_uid: str, rid: UUID
) -> dict[str, Any] | None:
    try:
        return await CrudRepository(spec, ro_engine=ro_engine).get(
            owner_uid=owner_uid, resource_id=rid
        )
    except NotFoundError:
        return None


@dataclass(slots=True)
class LoadedCurve:
    body: CommodityCurveBody
    entity_id: UUID | None = None


@dataclass(slots=True)
class LoadedSpot:
    body: SpotPriceBody
    entity_id: UUID | None = None


async def load_commodity_curve(ro_engine: AsyncEngine, owner_uid: str, rid: UUID) -> LoadedCurve:
    row = await _get(COMMODITY_CURVES_SPEC, ro_engine, owner_uid, rid)
    if row is None:
        raise cerr.not_found(cerr.COMMODITY_CURVE_NOT_FOUND, "Commodity curve", rid)
    # A key absent / NULL in the row takes the model default (rows written before 0022).
    fields = {k: row[k] for k in CommodityCurveBody.model_fields if row.get(k) is not None}
    return LoadedCurve(body=CommodityCurveBody.model_validate(fields), entity_id=rid)


async def load_spot_price(ro_engine: AsyncEngine, owner_uid: str, rid: UUID) -> LoadedSpot:
    row = await _get(COMMODITY_SPOT_PRICES_SPEC, ro_engine, owner_uid, rid)
    if row is None:
        raise cerr.not_found(cerr.COMMODITY_SPOT_PRICE_NOT_FOUND, "Commodity spot price", rid)
    fields = {k: row[k] for k in SpotPriceBody.model_fields if row.get(k) is not None}
    return LoadedSpot(body=SpotPriceBody.model_validate(fields), entity_id=rid)


async def load_swap(ro_engine: AsyncEngine, owner_uid: str, rid: UUID) -> CommoditySwapTrade:
    row = await _get(COMMODITY_SWAPS_SPEC, ro_engine, owner_uid, rid)
    if row is None:
        raise cerr.not_found(cerr.COMMODITY_SWAP_NOT_FOUND, "Commodity swap", rid)
    return CommoditySwapTrade.model_validate(
        {
            "leg1": row.get("leg1"),
            "leg2": row.get("leg2"),
            "common_pricing": bool(row.get("common_pricing") or False),
        }
    )


# ---------------------------------------------------------------------------
# Rate curves
# ---------------------------------------------------------------------------


@dataclass(slots=True)
class RateCurve:
    """A rate curve as the translator reads it + its wire id and labels."""

    raw: dict[str, Any]
    engine_id: str
    name: str
    currency: str | None
    entity_id: UUID | None = None


@dataclass(slots=True)
class RateCurves:
    """Rate curves of one request, keyed by stored id and by inline id."""

    by_entity: dict[str, RateCurve] = field(default_factory=dict)
    by_engine_id: dict[str, RateCurve] = field(default_factory=dict)

    def all(self) -> list[RateCurve]:
        return list(self.by_engine_id.values())


def inline_rate_curves(raws: Sequence[Mapping[str, Any]]) -> RateCurves:
    out = RateCurves()
    for i, raw in enumerate(raws):
        resolved = as_resolved_curve(raw, i)
        engine_id = resolved_curve_id(resolved)
        if engine_id in out.by_engine_id:
            raise cerr.invalid(
                f"curves[{i}]: curve id {engine_id!r} is given twice.", field=f"curves[{i}]"
            )
        currency = raw.get("currency") if isinstance(raw.get("currency"), str) else None
        out.by_engine_id[engine_id] = RateCurve(
            raw=dict(raw), engine_id=engine_id, name=engine_id, currency=currency
        )
    return out


async def add_stored_rate_curve(
    curves: RateCurves, ro_engine: AsyncEngine, owner_uid: str, rid: UUID
) -> RateCurve:
    key = str(rid)
    if key in curves.by_entity:
        return curves.by_entity[key]
    row = await _get(CURVES_SPEC, ro_engine, owner_uid, rid)
    if row is None:
        raise cerr.not_found(cerr.COMMODITY_DISCOUNT_CURVE_NOT_FOUND, "Discount curve", rid)
    raw_body = row.get("body")
    body: dict[str, Any] = raw_body if isinstance(raw_body, dict) else {}
    reference = row.get("reference_date")
    raw = {
        **body,
        "name": key,
        "currency": row.get("currency"),
        "day_counter": row.get("day_counter"),
        "helper_kind": row.get("helper_kind"),
        "reference_date": reference.isoformat() if isinstance(reference, date) else reference,
        "points": list(row.get("points") or []),
    }
    curve = RateCurve(
        raw=raw,
        engine_id=key,
        name=str(row.get("name") or key),
        currency=row.get("currency") if isinstance(row.get("currency"), str) else None,
        entity_id=rid,
    )
    curves.by_entity[key] = curve
    curves.by_engine_id[key] = curve
    return curve


async def translate_rate_curves(
    curves: Sequence[RateCurve],
    as_of: date,
    md_client: MdClient,
    *,
    overrides: Sequence[Any] = (),
) -> PricingT:
    """``Pricing`` with ``as_of_date``, the curves (may be none) and calendar overrides."""

    pricing = await _translate_rate_curves(curves, as_of, md_client)
    if overrides:
        try:
            pricing.calendarOverrides = engine_map.calendar_overrides(overrides)
        except engine_map.EngineShapeError as exc:
            raise cerr.invalid(str(exc), field=exc.path) from exc
    return pricing


async def _translate_rate_curves(
    curves: Sequence[RateCurve], as_of: date, md_client: MdClient
) -> PricingT:
    if not curves:
        pricing = PricingT()
        pricing.asOfDate = as_of.isoformat()
        return pricing
    resolved_curves = [as_resolved_curve(c.raw, i) for i, c in enumerate(curves)]
    quote_ids = list(collect_quote_ids(resolved_curves))
    quotes: list[ResolvedQuoteValue] = []
    if quote_ids:
        try:
            found = await md_client.resolve_quotes(quote_ids, as_of)
        except MdClientError as exc:
            raise map_md_client_error(
                exc, canonical_id=quote_ids[0], as_of=as_of.isoformat()
            ) from exc
        quotes = [
            ResolvedQuoteValue(canonical_id=r.canonical_id, as_of=as_of, value=float(r.value))
            for r in found
            if r.found and r.value is not None
        ]
        missing = sorted(set(quote_ids) - {q.canonical_id for q in quotes})
        if missing:
            raise cerr.resolution_failed(
                (
                    f"Failed to resolve {len(missing)} quote id(s) of the discount curves at "
                    f"as_of={as_of.isoformat()}: {', '.join(missing)}."
                ),
                [
                    {"canonical_id": m, "as_of": as_of.isoformat(), "product": cerr.PRODUCT}
                    for m in missing
                ],
            )
    resolved = ResolvedMarketData(
        as_of=as_of.isoformat(), curves=tuple(resolved_curves), quotes=tuple(quotes)
    )
    try:
        return build_pricing_from_resolved(resolved)
    except TranslationError as exc:
        mapped = map_generic_translation_error(exc, product=cerr.PRODUCT)
        if mapped is not None:
            raise mapped from exc
        raw_details = getattr(exc, "details", None)
        raise cerr.resolution_failed(
            f"Discount curve translation failed: {getattr(exc, 'reason', None) or exc}",
            [
                {**d, "product": cerr.PRODUCT}
                for d in (raw_details if isinstance(raw_details, list) else [{}])
            ],
        ) from exc


def check_as_of(kind: str, name: str, dated: date, as_of: date) -> None:
    if dated != as_of:
        raise as_of_mismatch_error(
            AsOfMismatchError(
                entity=name, kind=kind, reference_date=dated.isoformat(), as_of=as_of.isoformat()
            ),
            product=cerr.PRODUCT,
        )


def check_currency(
    *, what: str, name: str, currency: str, curve: RateCurve, field_path: str
) -> None:
    if curve.currency and curve.currency != currency:
        raise cerr.currency_mismatch(
            what=what,
            name=name,
            currency=currency,
            curve=curve.name,
            curve_currency=curve.currency,
            field=field_path,
        )


async def average_quote_curves(
    curve: CommodityCurveBody | SpotPriceBody,
    rates: RateCurves,
    *,
    ro_engine: AsyncEngine,
    owner_uid: str,
    field_prefix: str = "",
) -> dict[str, str]:
    """Load the stored discount curves of ``curve``'s average quotes; stored id -> wire id."""

    what = "Commodity curve" if isinstance(curve, CommodityCurveBody) else "Commodity spot price"
    ids: dict[str, str] = {}
    for i, quote in enumerate(curve.average_quotes):
        rate: RateCurve | None = None
        if quote.discount_curve_id is not None:
            rate = await add_stored_rate_curve(
                rates, ro_engine, owner_uid, UUID(quote.discount_curve_id)
            )
            ids[str(quote.discount_curve_id)] = rate.engine_id
        elif quote.discounting_curve is not None:
            rate = rates.by_engine_id.get(quote.discounting_curve)
        if rate is not None:
            check_currency(
                what=what,
                name=curve.name,
                currency=curve.currency,
                curve=rate,
                field_path=f"{field_prefix}average_quotes[{i}]",
            )
    return ids


# ---------------------------------------------------------------------------
# Basis curves: their bases
# ---------------------------------------------------------------------------

_MAX_BASE_DEPTH = 16


@dataclass(slots=True)
class CurveSet:
    """Commodity curves to build in one call: every base before the curves using it."""

    curves: list[LoadedCurve] = field(default_factory=list)
    roles: list[str] = field(default_factory=list)
    base_ids: dict[str, str] = field(default_factory=dict)
    """Stored base curve id -> its contract id (the engine names a base by contract id)."""

    def contract_ids(self) -> list[str]:
        return [c.body.contract.id for c in self.curves]


def _curve_key(loaded: LoadedCurve) -> str:
    if loaded.entity_id is not None:
        return f"id:{loaded.entity_id}"
    return f"inline:{loaded.body.contract.id}"


async def with_bases(
    curves: Sequence[LoadedCurve],
    *,
    inline: Mapping[str, CommodityCurveBody],
    ro_engine: AsyncEngine,
    owner_uid: str,
    as_of: date,
    role: str = "leg",
) -> CurveSet:
    """``curves`` plus every base they need, bases first, each curve once.

    A stored base is loaded by ``basis.base_commodity_curve_id`` (a 404
    ``commodity_curve_not_found`` names the field), an inline base is the curve
    of ``inline`` with ``basis.base_contract_id`` as contract id (not found:
    left to the engine, which answers ``UnknownBase``). A cycle of bases is
    sent as is (the engine answers ``BasisCycle``). Every base is checked for
    the as-of date and the basis curve's currency.
    """

    out = CurveSet()
    done: set[str] = set()
    visiting: set[str] = set()
    top = {_curve_key(c) for c in curves}
    # A requested curve stands for its stored row and for its contract id: a
    # base chain leading back to it (by id, or to a stored curve of the same
    # contract when the requested body is inline) reaches the requested body,
    # so a cycle stays a cycle (the engine's BasisCycle), not two entries of
    # one contract.
    by_id = {str(c.entity_id): c for c in curves if c.entity_id is not None}
    by_contract = {c.body.contract.id: c for c in curves}

    async def visit(loaded: LoadedCurve, depth: int) -> None:
        key = _curve_key(loaded)
        if key in done or key in visiting or depth > _MAX_BASE_DEPTH:
            return
        visiting.add(key)
        basis = loaded.body.basis
        if basis is not None:
            base: LoadedCurve | None = None
            if basis.base_commodity_curve_id is not None:
                rid = UUID(basis.base_commodity_curve_id)
                try:
                    base = by_id.get(str(rid)) or await load_commodity_curve(
                        ro_engine, owner_uid, rid
                    )
                except HTTPException as exc:
                    details = getattr(exc, "details", None)
                    if isinstance(details, list) and details and isinstance(details[0], dict):
                        details[0]["field"] = "basis.base_commodity_curve_id"
                        details[0]["commodity_curve"] = loaded.body.name
                    raise
                requested = by_contract.get(base.body.contract.id)
                if requested is not None and requested.entity_id is None:
                    base = requested
                out.base_ids[str(rid)] = base.body.contract.id
            else:
                body = inline.get(str(basis.base_contract_id))
                base = LoadedCurve(body=body) if body is not None else None
            if base is not None:
                check_as_of("Commodity curve", base.body.name, base.body.as_of_date, as_of)
                if base.body.currency != loaded.body.currency:
                    raise cerr.base_currency_mismatch(
                        name=loaded.body.name,
                        currency=loaded.body.currency,
                        base=base.body.name,
                        base_id=str(base.entity_id) if base.entity_id is not None else None,
                        base_currency=base.body.currency,
                        field=(
                            "basis.base_commodity_curve_id"
                            if basis.base_commodity_curve_id is not None
                            else "basis.base_contract_id"
                        ),
                    )
                await visit(base, depth + 1)
        visiting.discard(key)
        if key not in done:
            done.add(key)
            out.curves.append(loaded)
            out.roles.append(role if key in top else "base")

    for loaded in curves:
        await visit(loaded, 0)
    return out


@dataclass(slots=True)
class SpotSet:
    """Spot prices to build in one call: every base before the spot prices using it."""

    spots: list[LoadedSpot] = field(default_factory=list)
    roles: list[str] = field(default_factory=list)
    base_ids: dict[str, str] = field(default_factory=dict)
    """Stored base spot price id -> its engine id (its name)."""
    base_keys: set[str] = field(default_factory=set)
    """Keys (:func:`_spot_key`) of the spot prices some entry uses as its base."""

    def key_of(self, spot: LoadedSpot) -> str:
        return _spot_key(spot)


def _spot_key(loaded: LoadedSpot) -> str:
    if loaded.entity_id is not None:
        return f"id:{loaded.entity_id}"
    return f"inline:{loaded.body.name}"


async def with_spot_bases(
    spots: Sequence[LoadedSpot],
    *,
    inline: Mapping[str, SpotPriceBody],
    ro_engine: AsyncEngine,
    owner_uid: str,
    as_of: date,
    role: str = "leg",
) -> SpotSet:
    """``spots`` plus every base spot price they need, bases first, each once.

    Same rules as :func:`with_bases`: a stored base by
    ``basis.base_commodity_spot_price_id`` (404 ``commodity_spot_price_not_found`` naming
    the field), an inline base by name from ``inline`` (missing: the engine's
    ``UnknownBase``), a cycle sent as is (``BasisCycle``), every base dated the
    as-of date and quoted in the same currency.
    """

    out = SpotSet()
    done: set[str] = set()
    visiting: set[str] = set()
    top = {_spot_key(s) for s in spots}
    by_id = {str(s.entity_id): s for s in spots if s.entity_id is not None}
    by_name = {s.body.name: s for s in spots}

    async def visit(loaded: LoadedSpot, depth: int) -> None:
        key = _spot_key(loaded)
        if key in done or key in visiting or depth > _MAX_BASE_DEPTH:
            return
        visiting.add(key)
        basis = loaded.body.basis
        if basis is not None:
            base: LoadedSpot | None = None
            ref_field = "basis.base_commodity_spot_price_id"
            if basis.base_commodity_spot_price_id is not None:
                rid = UUID(basis.base_commodity_spot_price_id)
                try:
                    base = by_id.get(str(rid)) or await load_spot_price(ro_engine, owner_uid, rid)
                except HTTPException as exc:
                    details = getattr(exc, "details", None)
                    if isinstance(details, list) and details and isinstance(details[0], dict):
                        details[0]["field"] = ref_field
                        details[0]["commodity_spot_price"] = loaded.body.name
                    raise
                requested = by_name.get(base.body.name)
                if requested is not None and requested.entity_id is None:
                    base = requested
                out.base_ids[str(rid)] = base.body.name
            else:
                ref_field = "basis.base_spot_id"
                body = inline.get(str(basis.base_spot_id))
                base = (by_name.get(str(basis.base_spot_id)) if body is None else None) or (
                    LoadedSpot(body=body) if body is not None else None
                )
            if base is not None:
                check_as_of("Commodity spot price", base.body.name, base.body.as_of_date, as_of)
                if base.body.currency != loaded.body.currency:
                    raise cerr.base_currency_mismatch(
                        name=loaded.body.name,
                        currency=loaded.body.currency,
                        base=base.body.name,
                        base_id=str(base.entity_id) if base.entity_id is not None else None,
                        base_currency=base.body.currency,
                        field=ref_field,
                        what="Commodity spot price",
                    )
                out.base_keys.add(_spot_key(base))
                await visit(base, depth + 1)
        visiting.discard(key)
        if key not in done:
            done.add(key)
            out.spots.append(loaded)
            out.roles.append(role if key in top else "base")

    for loaded in spots:
        await visit(loaded, 0)
    return out


# ---------------------------------------------------------------------------
# Engine calls (+ trace stages)
# ---------------------------------------------------------------------------


async def call_engine(
    *,
    trace: TraceRecorder,
    engine_client: EngineClient,
    rpc: EngineRpc,
    root: object,
    summarize: Callable[[dict[str, Any]], dict[str, Any]],
    decoder: Callable[[bytes], Any],
) -> Any:  # noqa: ANN401 -- the decoder's result
    request_bytes = pack(root)
    if trace.enabled:
        try:
            view: dict[str, Any] = decode(f"{rpc.value}Request", request_bytes)
        except Exception as exc:
            view = {"__undecodable__": True, "exc_type": type(exc).__name__}
        trace.stage(
            STAGE_ENGINE_REQUEST,
            {"rpc": rpc.value, "request_bytes": len(request_bytes), "decoded": view},
            summary=f"{rpc.value}: {len(request_bytes)} bytes",
        )
    started = time.monotonic()
    response = await engine_client.call(rpc, request_bytes)
    result = decoder(response)
    record_engine_response(
        trace,
        summarize(result if isinstance(result, dict) else {"curves": result}),
        duration_ms=elapsed_ms(started),
    )
    return result


def _engine_details(exc: EngineRpcError) -> dict[str, Any] | None:
    """The engine's structured details: trailer ``quantra-error-details-bin`` (JSON)."""

    trailers = getattr(exc, "trailers", None) or {}
    preferred = trailers.get(engine_map.DETAILS_TRAILER)
    if preferred is not None:
        found = engine_map.engine_details_from_trailer(preferred)
        if found is not None:
            return found
    for value in trailers.values():
        found = engine_map.engine_details_from_trailer(value)
        if found is not None:
            return found
    return None


BuildBody = CommodityCurveBody | SpotPriceBody
"""One entry of a ``BuildCommodityCurves`` call: a contract curve or a spot price."""


def _name_entry(names: Sequence[tuple[str, UUID | None]], index: object) -> dict[str, str]:
    if not isinstance(index, int) or not 0 <= index < len(names):
        return {}
    name, rid = names[index]
    entry = {"name": name}
    if rid is not None:
        entry["id"] = str(rid)
    return entry


def _kind(body: object) -> str:
    return "spot_price" if isinstance(body, SpotPriceBody) else "commodity_curve"


def enrich_sensitivities(
    report: Mapping[str, Any],
    *,
    names: Sequence[tuple[str, UUID | None]],
    bodies: Sequence[BuildBody],
) -> None:
    """Name the base of every sensitivity the engine tags with ``curve`` (an entry index).

    Adds ``curve_name``, ``commodity_curve_role: "base"`` and
    ``commodity_curve_id`` / ``commodity_spot_price_id`` (stored bases) in place;
    the engine's ``curve`` index stays. The entry's own inputs carry none of them.
    """

    for key in ("months", "points"):
        for row in report.get(key) or []:
            if not isinstance(row, dict):
                continue
            for sens in row.get("sensitivities") or []:
                if not isinstance(sens, dict):
                    continue
                index = sens.get("curve")
                named = _name_entry(names, index)
                if not named:
                    continue
                sens["curve_name"] = named["name"]
                sens["commodity_curve_role"] = "base"
                if "id" in named:
                    id_key = (
                        "commodity_spot_price_id"
                        if _kind(bodies[int(index)]) == "spot_price"  # type: ignore[arg-type]
                        else "commodity_curve_id"
                    )
                    sens[id_key] = named["id"]


def map_build_error(  # noqa: PLR0912 -- one branch per detail named
    exc: Exception,
    *,
    names: Sequence[tuple[str, UUID | None]] = (),
    resolved: Sequence[Sequence[ResolvedPriceQuote]] = (),
    bodies: Sequence[BuildBody] = (),
    roles: Sequence[str] = (),
) -> HTTPException:
    """A failed ``BuildCommodityCurves``: the engine's 400/404 -> typed 4xx, else the usual map.

    ``resolved`` (per curve, the linked rows' values) names the series on a
    refused row that is linked (``quote_id``; ``quoted_value`` is the value read).
    ``bodies`` (per curve) finish the field path (:func:`engine_map.field_for_body`);
    ``roles`` say whether the refused entry is a base built for a basis curve.
    A base named by index (``base_curve``) gains ``base_commodity_curve`` (its
    stored id, also ``base_commodity_curve_id``) and ``base_curve_name``; the
    engine's ``cycle`` of request positions becomes ``[{name, id}]`` (the
    positions stay in ``cycle_positions``).
    """

    if isinstance(exc, EngineRpcError) and exc.code in {"INVALID_ARGUMENT", "NOT_FOUND"}:
        message = exc.details or str(exc)
        found = exc.code == "NOT_FOUND"
        details = engine_map.refusal_details(
            message, not_found=found, engine_details=_engine_details(exc)
        )
        curve = details.get("curve")
        if curve is None and len(bodies) == 1:
            curve = 0
        if isinstance(curve, int) and 0 <= curve < len(bodies):
            engine_map.field_for_body(details, bodies[curve])
        named = _name_entry(names, curve)
        if named:
            details["commodity_curve"] = named["name"]
            if "id" in named:
                details["commodity_curve_id"] = named["id"]
            if isinstance(curve, int) and 0 <= curve < len(bodies):
                details["entry_kind"] = _kind(bodies[curve])
                if details["entry_kind"] == "spot_price" and "id" in named:
                    details["commodity_spot_price_id"] = named["id"]
        if isinstance(curve, int) and 0 <= curve < len(roles) and roles[curve] == "base":
            details["commodity_curve_role"] = "base"
        base_index = details.get("base_curve")
        base = _name_entry(names, base_index)
        if base:
            details["base_curve_name"] = base["name"]
            if "id" in base:
                details["base_commodity_curve"] = base["id"]
                if isinstance(base_index, int) and _kind(bodies[base_index]) == "spot_price":
                    details["base_commodity_spot_price_id"] = base["id"]
                else:
                    details["base_commodity_curve_id"] = base["id"]
        cycle = details.get("cycle")
        if isinstance(cycle, list):
            # The engine names request positions; the caller knows curves.
            details["cycle_positions"] = cycle
            details["cycle"] = [_name_entry(names, i) for i in cycle]
        if isinstance(curve, int) and 0 <= curve < len(resolved):
            quotes.enrich_refusal(details, resolved[curve])
        details["product"] = cerr.PRODUCT
        return cerr.build_refused(engine_map.refusal_message(message), details, not_found_=found)
    return map_engine_client_error(exc)


async def build_curves(
    *,
    trace: TraceRecorder,
    engine_client: EngineClient,
    curves: Sequence[BuildBody],
    entity_ids: Sequence[UUID | None],
    discount_ids: Mapping[str, str],
    pricing: PricingT,
    include_details: bool,
    resolved: Sequence[Sequence[ResolvedPriceQuote]] = (),
    base_ids: Mapping[str, str] | None = None,
    roles: Sequence[str] = (),
    spot_base_ids: Mapping[str, str] | None = None,
) -> list[dict[str, Any]]:
    """One ``BuildCommodityCurves`` call; the built ``{contract | spot, report}`` list.

    ``curves`` (contract curves and spot prices, in request order: a basis
    curve's base before it) carry values only (links resolved by
    :mod:`.quotes`); ``base_ids`` maps a stored base curve id to its contract
    id, ``spot_base_ids`` a stored base spot price id to its name. Every
    report's base sensitivities are named (:func:`enrich_sensitivities`).
    """

    try:
        entries = [
            engine_map.build_entry_json(c, discount_ids, base_ids, spot_base_ids) for c in curves
        ]
        root = engine_map.build_request(entries, pricing=pricing, include_details=include_details)
    except engine_map.EngineShapeError as exc:
        raise cerr.invalid(
            f"{engine_map.engine_path_to_field(exc.path)}: {exc.message}",
            field=engine_map.engine_path_to_field(exc.path),
        ) from exc
    try:
        built: list[dict[str, Any]] = await call_engine(
            trace=trace,
            engine_client=engine_client,
            rpc=EngineRpc.BUILD_COMMODITY_CURVES,
            root=root,
            summarize=_summarize_build,
            decoder=engine_map.decode_build_response,
        )
    except (EngineClientError, NotImplementedError, OSError) as exc:
        record_engine_error(trace, exc)
        raise map_build_error(
            exc,
            names=[(c.name, eid) for c, eid in zip(curves, entity_ids, strict=True)],
            resolved=resolved,
            bodies=curves,
            roles=roles,
        ) from exc
    if len(built) != len(curves):
        raise map_engine_client_error(ValueError("decode_commodity_curves: wrong number of curves"))
    names = [(c.name, eid) for c, eid in zip(curves, entity_ids, strict=True)]
    for row in built:
        report = row.get("report") if isinstance(row, dict) else None
        if isinstance(report, dict):
            enrich_sensitivities(report, names=names, bodies=curves)
    return built


def _summarize_build(result: dict[str, Any]) -> dict[str, Any]:
    curves = result.get("curves") or []
    return {
        "curves": [
            {
                "contract_id": (c.get("contract") or {}).get("id"),
                "spot_id": (c.get("spot") or {}).get("id"),
                **{
                    k: (c.get("report") or {}).get(k)
                    for k in ("status", "unknowns", "equations", "rank", "max_repricing_difference")
                },
            }
            for c in curves
            if isinstance(c, dict)
        ]
    }


def summarize_swap(result: dict[str, Any]) -> dict[str, Any]:
    return {
        "npv": result.get("npv"),
        "fair_fixed_price": result.get("fair_fixed_price"),
        "fair_spread": result.get("fair_spread"),
        "legs": [{"npv": leg.get("npv")} for leg in result.get("legs") or []],
        "deltas": len(result.get("deltas") or []),
    }


# ---------------------------------------------------------------------------
# Swap legs
# ---------------------------------------------------------------------------


@dataclass(slots=True)
class SwapMarket:
    """What a swap's legs use, resolved."""

    rates: RateCurves
    curves: list[LoadedCurve] = field(default_factory=list)
    spots: list[LoadedSpot] = field(default_factory=list)
    legs: list[engine_map.LegRefs] = field(default_factory=list)
    leg_discount: list[RateCurve] = field(default_factory=list)


async def resolve_swap_market(
    trade: CommoditySwapTrade,
    *,
    inline_curves: Sequence[CommodityCurveBody],
    inline_spots: Sequence[SpotPriceBody],
    inline_rates: Sequence[Mapping[str, Any]],
    ro_engine: AsyncEngine,
    owner_uid: str,
    as_of: date,
) -> SwapMarket:
    market = SwapMarket(rates=inline_rate_curves(inline_rates))
    curve_by_contract = {c.contract.id: c for c in inline_curves}
    spot_by_name = {s.name: s for s in inline_spots}
    loaded_curves: dict[str, LoadedCurve] = {}
    loaded_spots: dict[str, LoadedSpot] = {}

    for label, leg in (("leg1", trade.leg1), ("leg2", trade.leg2)):
        if leg.discount_curve_id is not None:
            discount = await add_stored_rate_curve(
                market.rates, ro_engine, owner_uid, UUID(leg.discount_curve_id)
            )
        else:
            maybe = market.rates.by_engine_id.get(str(leg.discounting_curve))
            if maybe is None:
                raise cerr.invalid(
                    f"{label}.discounting_curve {leg.discounting_curve!r} is not in the "
                    "request's curves.",
                    field=f"{label}.discounting_curve",
                )
            discount = maybe
        market.leg_discount.append(discount)

        contract_id: str | None = None
        spot_id: str | None = None
        if isinstance(leg.price, FuturesPrice):
            loaded = await _leg_curve(
                leg.price, label, curve_by_contract, loaded_curves, ro_engine, owner_uid=owner_uid
            )
            contract_id = loaded.body.contract.id
            check_as_of("Commodity curve", loaded.body.name, loaded.body.as_of_date, as_of)
            check_currency(
                what="Commodity curve",
                name=loaded.body.name,
                currency=loaded.body.currency,
                curve=discount,
                field_path=f"{label}.discount_curve_id",
            )
        elif isinstance(leg.price, SpotPrice):
            spot = await _leg_spot(
                leg.price, label, spot_by_name, loaded_spots, ro_engine, owner_uid=owner_uid
            )
            spot_id = spot.body.name
            check_as_of("Commodity spot price", spot.body.name, spot.body.as_of_date, as_of)
            check_currency(
                what="Commodity spot price",
                name=spot.body.name,
                currency=spot.body.currency,
                curve=discount,
                field_path=f"{label}.discount_curve_id",
            )
        market.legs.append(
            engine_map.LegRefs(
                discounting_curve=discount.engine_id, contract_id=contract_id, spot_id=spot_id
            )
        )

    market.curves = list(loaded_curves.values())
    market.spots = list(loaded_spots.values())
    _check_fixed_leg_currency(trade, market)
    seen: dict[str, str] = {}
    for c in market.curves:
        other = seen.setdefault(c.body.contract.id, c.body.name)
        if other != c.body.name:
            raise cerr.invalid(
                f"Commodity curves {other!r} and {c.body.name!r} both define contract "
                f"{c.body.contract.id!r}; a swap can use one curve per contract id.",
                field="contract.id",
            )
    return market


def check_unique_contracts(curve_set: CurveSet) -> None:
    """One curve per contract id in a swap's market (legs and bases)."""

    seen: dict[str, str] = {}
    for c in curve_set.curves:
        other = seen.setdefault(c.body.contract.id, c.body.name)
        if other != c.body.name:
            raise cerr.invalid(
                f"Commodity curves {other!r} and {c.body.name!r} both define contract "
                f"{c.body.contract.id!r}; a swap can use one curve per contract id (a basis "
                "curve's base counts).",
                field="contract.id",
            )


def _check_fixed_leg_currency(trade: CommoditySwapTrade, market: SwapMarket) -> None:
    currencies = {c.body.currency for c in market.curves} | {s.body.currency for s in market.spots}
    if len(currencies) != 1:
        return
    (currency,) = currencies
    for label, leg, discount in zip(
        ("leg1", "leg2"), (trade.leg1, trade.leg2), market.leg_discount, strict=True
    ):
        if leg.price_type == "CommodityFixedPrice":
            check_currency(
                what="The swap's prices",
                name=label,
                currency=currency,
                curve=discount,
                field_path=f"{label}.discount_curve_id",
            )


async def _leg_curve(
    price: FuturesPrice,
    label: str,
    inline: Mapping[str, CommodityCurveBody],
    loaded: dict[str, LoadedCurve],
    ro_engine: AsyncEngine,
    *,
    owner_uid: str,
) -> LoadedCurve:
    if price.commodity_curve_id is not None:
        key = f"id:{price.commodity_curve_id}"
        if key not in loaded:
            loaded[key] = await load_commodity_curve(
                ro_engine, owner_uid, UUID(price.commodity_curve_id)
            )
        return loaded[key]
    key = f"inline:{price.contract_id}"
    if key not in loaded:
        body = inline.get(str(price.contract_id))
        if body is None:
            raise cerr.invalid(
                f"{label}.price.contract_id {price.contract_id!r} names no curve in "
                "commodity_curves.",
                field=f"{label}.price.contract_id",
            )
        loaded[key] = LoadedCurve(body=body)
    return loaded[key]


async def _leg_spot(
    price: SpotPrice,
    label: str,
    inline: Mapping[str, SpotPriceBody],
    loaded: dict[str, LoadedSpot],
    ro_engine: AsyncEngine,
    *,
    owner_uid: str,
) -> LoadedSpot:
    if price.spot_price_id is not None:
        key = f"id:{price.spot_price_id}"
        if key not in loaded:
            loaded[key] = await load_spot_price(ro_engine, owner_uid, UUID(price.spot_price_id))
        return loaded[key]
    key = f"inline:{price.spot_id}"
    if key not in loaded:
        body = inline.get(str(price.spot_id))
        if body is None:
            raise cerr.invalid(
                f"{label}.price.spot_id {price.spot_id!r} names no spot price in spot_prices.",
                field=f"{label}.price.spot_id",
            )
        loaded[key] = LoadedSpot(body=body)
    return loaded[key]


def leg_engine_json(leg: CommoditySwapLeg, refs: engine_map.LegRefs) -> dict[str, Any]:
    return engine_map.leg_json(leg, refs)


@dataclass(slots=True)
class BuildEntry:
    """One ``pricing.commodity.curve_builds`` entry of a swap request."""

    body: BuildBody
    entity_id: UUID | None
    role: str
    resolved: list[ResolvedPriceQuote] = field(default_factory=list)

    @property
    def kind(self) -> str:
        return _kind(self.body)

    @property
    def engine_id(self) -> str:
        if isinstance(self.body, CommodityCurveBody):
            return self.body.contract.id
        return self.body.name


def _row_of(  # noqa: PLR0911, PLR0912 -- one branch per row kind
    entry: BuildEntry, row: Mapping[str, Any]
) -> str | None:
    """The body row a quote delta is about (``contract.months[i]``, ``basis.quotes[j]``, ...)."""

    body = entry.body
    quote = row.get("average_quote")
    if isinstance(quote, int):
        return f"average_quotes[{quote}]"
    if isinstance(body, CommodityCurveBody):
        month = row.get("month")
        if not isinstance(month, str):
            return None
        for i, m in enumerate(body.contract.months):
            if m.month == month and (m.price is not None or m.quote_id is not None):
                return f"contract.months[{i}]"
        if body.basis is not None:
            for i, q in enumerate(body.basis.quotes):
                if q.month == month:
                    return f"basis.quotes[{i}]"
        return None
    day = row.get("date")
    if not isinstance(day, str):
        return None
    for i, p in enumerate(body.points):
        if p.date == day and p.price is not None:
            return f"points[{i}]"
    if body.basis is not None:
        for i, sq in enumerate(body.basis.quotes):
            if sq.date == day:
                return f"basis.quotes[{i}]"
    return None


def enrich_quote_deltas(
    rows: Sequence[Mapping[str, Any]], entries: Sequence[BuildEntry]
) -> list[dict[str, Any]]:
    """The engine's ``quote_deltas`` with the entity and the body row each input is.

    ``curve_id`` is an engine entry id: a contract id (contract entries) or a
    spot price's name (spot entries); contract entries are matched first.
    """

    by_id: dict[tuple[str, str], BuildEntry] = {(e.kind, e.engine_id): e for e in entries}
    out: list[dict[str, Any]] = []
    for raw in rows:
        row = dict(raw)
        cid = str(row.get("curve_id") or "")
        entry = by_id.get(("commodity_curve", cid)) or by_id.get(("spot_price", cid))
        if entry is not None:
            row["kind"] = entry.kind
            row["name"] = entry.body.name
            if entry.entity_id is not None:
                key = (
                    "commodity_curve_id"
                    if entry.kind == "commodity_curve"
                    else "commodity_spot_price_id"
                )
                row[key] = str(entry.entity_id)
            field_ = _row_of(entry, row)
            if field_ is not None:
                row["field"] = field_
                linked = next((r for r in entry.resolved if r.field == field_), None)
                if linked is not None:
                    row["quote_id"] = linked.quote_id
        out.append(row)
    return out


def map_swap_error(  # noqa: PLR0912 -- one branch per detail named
    exc: Exception,
    *,
    entries: Sequence[BuildEntry],
    trade: CommoditySwapTrade,
    market: SwapMarket,
    finished_spots: Sequence[LoadedSpot],
) -> HTTPException:
    """A failed ``PriceCommoditySwap`` with ``curve_builds``: typed 4xx.

    * a refusal about a ``curve_builds`` entry (details ``curve`` / path
      ``pricing.commodity.curve_builds[i]...``) is the build's:
      ``commodity_curve_build_refused`` / ``commodity_curve_build_not_found``,
      details exactly as on ``/v1/commodity-curves/build``;
    * a refusal about the swap (path ``swaps[0].commodity_swap...``) or a
      finished spot price is ``commodity_swap_refused`` (422; the engine's 404
      on an unknown reference too): ``details[0]`` = the engine's ``reason``,
      ``path``, ``date`` / ``month`` / ``contract_id`` / ``spot_id`` and the
      platform ``field`` in the swap body (``leg2.periods[0]``), with the
      curve / spot price entity named;
    * anything else: the usual engine mapping.
    """

    if not (isinstance(exc, EngineRpcError) and exc.code in {"INVALID_ARGUMENT", "NOT_FOUND"}):
        return map_engine_client_error(exc)
    message = exc.details or str(exc)
    engine_details = _engine_details(exc)
    if not engine_map.is_swap_refusal(engine_details, message):
        return map_build_error(
            exc,
            names=[(e.body.name, e.entity_id) for e in entries],
            resolved=[e.resolved for e in entries],
            bodies=[e.body for e in entries],
            roles=[e.role for e in entries],
        )
    details = engine_map.swap_refusal_details(
        message, engine_details=engine_details, not_found=exc.code == "NOT_FOUND"
    )
    spot_entry = details.pop("spot_entry", None)
    if isinstance(spot_entry, int) and 0 <= spot_entry < len(finished_spots):
        spot = finished_spots[spot_entry]
        details["spot_price"] = spot.body.name
        if spot.entity_id is not None:
            details["spot_price_id"] = str(spot.entity_id)
    field_ = details.get("field")
    legs = {"leg1": trade.leg1, "leg2": trade.leg2}
    if field_ == "common_pricing" and "leg" not in details:
        # The sentence did not name the leg: the trade does (the engine's order).
        details.update(
            engine_map.common_pricing_leg(
                fixed=(_is_fixed(trade.leg1), _is_fixed(trade.leg2)),
                one_price=(_one_price(trade.leg1), _one_price(trade.leg2)),
            )
        )
    if isinstance(field_, str):
        leg_name = field_.split(".", 1)[0]
        leg = legs.get(leg_name)
        if leg is not None:
            # An inline leg names inline objects: keep the engine's key.
            if isinstance(leg.price, FuturesPrice) and leg.price.contract_id is not None:
                details["field"] = field_.replace(".price.commodity_curve_id", ".price.contract_id")
            if isinstance(leg.price, SpotPrice) and leg.price.spot_id is not None:
                details["field"] = field_.replace(".price.spot_price_id", ".price.spot_id")
            if leg.discounting_curve is not None:
                details["field"] = str(details["field"]).replace(
                    ".discount_curve_id", ".discounting_curve"
                )
    contract_id = details.get("contract_id")
    if isinstance(contract_id, str):
        curve = next(
            (e for e in entries if e.kind == "commodity_curve" and e.engine_id == contract_id), None
        )
        if curve is not None:
            details["commodity_curve"] = curve.body.name
            if curve.entity_id is not None:
                details["commodity_curve_id"] = str(curve.entity_id)
    spot_id = details.get("spot_id")
    if isinstance(spot_id, str):
        spot_match = next((s for s in market.spots if s.body.name == spot_id), None)
        if spot_match is not None:
            details["spot_price"] = spot_match.body.name
            if spot_match.entity_id is not None:
                details["spot_price_id"] = str(spot_match.entity_id)
    details["product"] = cerr.PRODUCT
    return cerr.swap_refused(engine_map.refusal_message(message), details)


def _is_fixed(leg: CommoditySwapLeg) -> bool:
    return leg.price_type == "CommodityFixedPrice"


def _one_price(leg: CommoditySwapLeg) -> bool:
    return isinstance(leg.price, FuturesPrice) and leg.price.observation == "OnePricePerPeriod"


__all__ = [
    "BuildBody",
    "BuildEntry",
    "CurveSet",
    "LoadedCurve",
    "LoadedSpot",
    "RateCurve",
    "RateCurves",
    "SpotSet",
    "SwapMarket",
    "add_stored_rate_curve",
    "average_quote_curves",
    "build_curves",
    "call_engine",
    "check_as_of",
    "check_currency",
    "check_unique_contracts",
    "enrich_quote_deltas",
    "enrich_sensitivities",
    "inline_rate_curves",
    "leg_engine_json",
    "load_commodity_curve",
    "load_spot_price",
    "load_swap",
    "map_build_error",
    "map_swap_error",
    "resolve_swap_market",
    "summarize_swap",
    "translate_rate_curves",
    "with_bases",
    "with_spot_bases",
]
