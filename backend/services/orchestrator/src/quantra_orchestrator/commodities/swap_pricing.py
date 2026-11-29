"""A commodity swap's market, built once, and engine requests of one or many swaps.

The pricing route (:func:`quantra_orchestrator.commodities.api.price_commodity_swap`)
prices one swap: :func:`prepare_swap_market` loads and resolves everything its
legs use (rate curves, commodity curves and spot prices with their bases, linked
quotes) into a :class:`PreparedSwapMarket`, then :func:`swaps_root` builds the
``PriceCommoditySwapRequest`` with that one swap. A valuation run prices every
swap of a book that uses the same curves and spot prices on ONE prepared market,
many swaps per request (the engine's ``swaps`` vector); the request of a single
swap is the route's, byte for byte.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import date
from typing import Any

from sqlalchemy.ext.asyncio import AsyncEngine

from quantra_common.engine_client import EngineClient, EngineRpc
from quantra_common.engine_client.fb_json import pack
from quantra_common.md_client import MdClient
from quantra_orchestrator.commodities import engine_map, quotes, service
from quantra_orchestrator.commodities import errors as cerr
from quantra_orchestrator.commodities.quotes import ResolvedCurve as LinkedCurve
from quantra_orchestrator.commodities.schemas import (
    CommodityCurveBody,
    CommoditySwapResult,
    CommoditySwapTrade,
    SpotPriceBody,
)
from quantra_orchestrator.tracing import TraceRecorder, elapsed_ms, record_load_entities


@dataclass(slots=True)
class PreparedSwapMarket:
    """Everything a commodity swap request carries besides the swaps themselves."""

    market: service.SwapMarket
    curve_set: service.CurveSet
    spot_set: service.SpotSet
    built_keys: set[str]
    finished_spots: list[service.LoadedSpot]
    linked: list[LinkedCurve]
    entries: list[service.BuildEntry]
    pricing: Any


async def prepare_swap_market(
    trade: CommoditySwapTrade,
    *,
    as_of: date,
    owner_uid: str,
    ro_engine: AsyncEngine,
    md_client: MdClient,
    inline_curves: Sequence[CommodityCurveBody] = (),
    inline_spots: Sequence[SpotPriceBody] = (),
    inline_rates: Sequence[Mapping[str, Any]] = (),
    calendar_overrides: Sequence[Any] = (),
    commodity_swap_id: object = None,
    trace: TraceRecorder | None = None,
    stage_started: float | None = None,
) -> PreparedSwapMarket:
    """Load, check and resolve the market of ``trade``'s legs (the route's steps)."""

    market = await service.resolve_swap_market(
        trade,
        inline_curves=inline_curves,
        inline_spots=inline_spots,
        inline_rates=inline_rates,
        ro_engine=ro_engine,
        owner_uid=owner_uid,
        as_of=as_of,
    )
    curve_set = await service.with_bases(
        market.curves,
        inline={c.contract.id: c for c in inline_curves},
        ro_engine=ro_engine,
        owner_uid=owner_uid,
        as_of=as_of,
    )
    service.check_unique_contracts(curve_set)
    spot_set = await service.with_spot_bases(
        market.spots,
        inline={s.name: s for s in inline_spots},
        ro_engine=ro_engine,
        owner_uid=owner_uid,
        as_of=as_of,
    )
    # A spot price is built when it has something to build or when another
    # entry uses it as its base (a finished base is given as a build entry);
    # the others go to ``spot_prices`` as they are.
    spots_to_build = [
        (s, role)
        for s, role in zip(spot_set.spots, spot_set.roles, strict=True)
        if s.body.needs_build() or spot_set.key_of(s) in spot_set.base_keys
    ]
    built_keys = {spot_set.key_of(s) for s, _ in spots_to_build}
    finished_spots = [s for s in spot_set.spots if spot_set.key_of(s) not in built_keys]
    discount_ids: dict[str, str] = {}
    members: list[service.BuildBody] = [c.body for c in curve_set.curves]
    members.extend(s.body for s, _ in spots_to_build)
    for member in members:
        discount_ids.update(
            await service.average_quote_curves(
                member, market.rates, ro_engine=ro_engine, owner_uid=owner_uid
            )
        )
    if trace is not None:
        record_load_entities(
            trace,
            {
                "commodity_swap_id": str(commodity_swap_id) if commodity_swap_id else None,
                "commodity_curves": [
                    {
                        "name": c.body.name,
                        "id": str(c.entity_id) if c.entity_id else None,
                        "role": role,
                    }
                    for c, role in zip(curve_set.curves, curve_set.roles, strict=True)
                ],
                "spot_prices": [
                    {
                        "name": s.body.name,
                        "id": str(s.entity_id) if s.entity_id else None,
                        "role": role,
                        "built": spot_set.key_of(s) in built_keys,
                    }
                    for s, role in zip(spot_set.spots, spot_set.roles, strict=True)
                ],
                "discount_curves": [
                    {"engine_id": r.engine_id, "name": r.name} for r in market.rates.all()
                ],
                "common_pricing": trade.common_pricing,
            },
            duration_ms=elapsed_ms(stage_started) if stage_started is not None else None,
        )
    linked = await quotes.resolve_curves(
        [c.body for c in curve_set.curves],
        entity_ids=[c.entity_id for c in curve_set.curves],
        md_client=md_client,
        trace=trace,
    )
    pricing = await service.translate_rate_curves(
        market.rates.all(), as_of, md_client, overrides=calendar_overrides
    )
    entries = [
        service.BuildEntry(body=r.body, entity_id=c.entity_id, role=role, resolved=r.resolved)
        for c, r, role in zip(curve_set.curves, linked, curve_set.roles, strict=True)
    ]
    entries.extend(
        service.BuildEntry(body=s.body, entity_id=s.entity_id, role=role)
        for s, role in spots_to_build
    )
    try:
        builds = [
            engine_map.build_entry_json(e.body, discount_ids, curve_set.base_ids, spot_set.base_ids)
            for e in entries
        ]
        pricing.commodity = engine_map.commodity_market(
            [], [engine_map.spot_json(s.body) for s in finished_spots], builds
        )
    except engine_map.EngineShapeError as exc:
        fld = engine_map.engine_path_to_field(exc.path)
        raise cerr.invalid(f"{fld}: {exc.message}", field=fld) from exc
    return PreparedSwapMarket(
        market=market,
        curve_set=curve_set,
        spot_set=spot_set,
        built_keys=built_keys,
        finished_spots=finished_spots,
        linked=linked,
        entries=entries,
        pricing=pricing,
    )


def swaps_root(
    prepared: PreparedSwapMarket,
    trades: Sequence[CommoditySwapTrade],
    *,
    include_flows: bool,
    include_observations: bool,
) -> Any:  # noqa: ANN401 -- a generated *T object
    """The ``PriceCommoditySwapRequest`` of ``trades`` on ``prepared`` (in order)."""

    legs = prepared.market.legs
    try:
        return engine_map.swaps_request(
            [
                (
                    service.leg_engine_json(t.leg1, legs[0]),
                    service.leg_engine_json(t.leg2, legs[1]),
                    t.common_pricing,
                )
                for t in trades
            ],
            pricing=prepared.pricing,
            include_flows=include_flows,
            include_observations=include_observations,
        )
    except engine_map.EngineShapeError as exc:
        fld = engine_map.engine_path_to_field(exc.path)
        raise cerr.invalid(f"{fld}: {exc.message}", field=fld) from exc


def swap_result(result_json: dict[str, Any], prepared: PreparedSwapMarket) -> CommoditySwapResult:
    """One decoded swap of the response as the route returns it (build summaries removed)."""

    result_json = dict(result_json)
    result_json.pop(engine_map.CURVE_BUILDS_KEY, None)
    result_json["quote_deltas"] = service.enrich_quote_deltas(
        result_json.get("quote_deltas") or [], prepared.entries
    )
    return CommoditySwapResult.model_validate(result_json)


async def price_swaps(
    engine: EngineClient,
    prepared: PreparedSwapMarket,
    trades: Sequence[CommoditySwapTrade],
    *,
    include_flows: bool,
) -> list[CommoditySwapResult]:
    """Price ``trades`` (all on ``prepared``) in ONE engine request; results in order.

    A refusal is mapped the way the route maps it (with the first trade's legs
    named); a valuation run splits a refused request down to single swaps.
    """

    root = swaps_root(prepared, trades, include_flows=include_flows, include_observations=False)
    try:
        response = await engine.call(EngineRpc.PRICE_COMMODITY_SWAP, pack(root))
        decoded = engine_map.decode_swap_responses(response)
    except Exception as exc:
        raise service.map_swap_error(
            exc,
            entries=prepared.entries,
            trade=trades[0],
            market=prepared.market,
            finished_spots=prepared.finished_spots,
        ) from exc
    if len(decoded) != len(trades):
        msg = f"the engine returned {len(decoded)} commodity swaps for {len(trades)}"
        raise RuntimeError(msg)
    return [swap_result(d, prepared) for d in decoded]


def commodity_market_refs(request: Mapping[str, Any]) -> list[dict[str, Any]]:
    """What a stored swap's legs reference (its market, for grouping)."""

    out: list[dict[str, Any]] = []
    for label in ("leg1", "leg2"):
        leg = request.get(label)
        leg = leg if isinstance(leg, Mapping) else {}
        price = leg.get("price")
        price = price if isinstance(price, Mapping) else {}
        out.append(
            {
                "discount_curve_id": leg.get("discount_curve_id"),
                "discounting_curve": leg.get("discounting_curve"),
                "price_type": leg.get("price_type"),
                "commodity_curve_id": price.get("commodity_curve_id"),
                "contract_id": price.get("contract_id"),
                "spot_price_id": price.get("spot_price_id"),
                "spot_id": price.get("spot_id"),
            }
        )
    return out


__all__ = [
    "PreparedSwapMarket",
    "commodity_market_refs",
    "prepare_swap_market",
    "price_swaps",
    "swap_result",
    "swaps_root",
]
