"""How a run prices each product kind.

Every product kind has a :class:`BatchProduct`: the product's route
assembler + market-data resolution run ONCE per market (on one trade of the
group, by reference, exactly as the route does), and the trades go to the
product's batch callable, many per engine request. Each engine request table
takes a vector of trades (``swaps``, ``bonds``, ``cds``, ``swaptions``,
``options``, ``fx_forwards``...). Equity options, inflation swaps, FX forwards
and commodity swaps went one trade per route call before 0.11.1.

A trade's *market* is what its saved row says about the market: the
``pricing`` block and the few top-level keys an assembler also reads (index
id, ``use_same_curve``...). :func:`market_key` turns that into a grouping key;
trades with the same key are priced on one resolved market. Grouping on more
keys than needed only makes more groups, never a wrong price.
"""

from __future__ import annotations

import json
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass
from datetime import date
from typing import Any, Final, cast
from uuid import UUID

from pydantic import BaseModel
from sqlalchemy.ext.asyncio import AsyncEngine

from quantra_common.engine_client import EngineClient
from quantra_common.md_client import MdClient
from quantra_orchestrator.commodities import service as commodity_service
from quantra_orchestrator.commodities import swap_pricing
from quantra_orchestrator.commodities.schemas import CommoditySwapPriceRequest, CommoditySwapTrade
from quantra_orchestrator.commodities.swap_pricing import commodity_market_refs
from quantra_orchestrator.pricing._translator import (
    CurveRole,
    ResolvedMarketData,
    resolved_curve_id,
)
from quantra_orchestrator.pricing.bonds import md_resolution as bonds_md
from quantra_orchestrator.pricing.bonds.assembler import (
    assemble_fixed,
    assemble_floating,
    collect_curves,
)
from quantra_orchestrator.pricing.bonds.engine_io import (
    price_fixed_bond_bundle,
    price_floating_bond_bundle,
)
from quantra_orchestrator.pricing.bonds.models import (
    FixedBondPriceRequest,
    FixedBondTrade,
    FloatingBondPriceRequest,
    FloatingBondTrade,
)
from quantra_orchestrator.pricing.cds import md_resolution as cds_md
from quantra_orchestrator.pricing.cds.assembler import assemble as assemble_cds
from quantra_orchestrator.pricing.cds.engine_io import price_cds_bundle
from quantra_orchestrator.pricing.cds.models import CdsPriceRequest, CdsTrade
from quantra_orchestrator.pricing.concurrency import EngineBatch
from quantra_orchestrator.pricing.equity_options import md_resolution as equity_md
from quantra_orchestrator.pricing.equity_options.assembler import assemble as assemble_equity
from quantra_orchestrator.pricing.equity_options.engine_io import price_equity_option_batch
from quantra_orchestrator.pricing.equity_options.models import (
    EquityOptionPriceRequest,
    EquityOptionTrade,
)
from quantra_orchestrator.pricing.fixings import with_resolved_fixings
from quantra_orchestrator.pricing.fx_forward import md_resolution as fx_md
from quantra_orchestrator.pricing.fx_forward.assembler import assemble as assemble_fx
from quantra_orchestrator.pricing.fx_forward.engine_io import price_fx_forward_batch
from quantra_orchestrator.pricing.fx_forward.models import FxForwardPriceRequest, FxForwardTrade
from quantra_orchestrator.pricing.market_bundle import BundleItem
from quantra_orchestrator.pricing.swap_ir import md_resolution as swap_md
from quantra_orchestrator.pricing.swap_ir.assembler import assemble as assemble_swap
from quantra_orchestrator.pricing.swap_ir.engine_io import price_swap_ir_bundle
from quantra_orchestrator.pricing.swap_ir.models import IrSwapPriceRequest, IrSwapTrade
from quantra_orchestrator.pricing.swaps_inflation import md_resolution as inflation_md
from quantra_orchestrator.pricing.swaps_inflation.assembler import assemble as assemble_inflation
from quantra_orchestrator.pricing.swaps_inflation.engine_io import price_swap_inflation_batch
from quantra_orchestrator.pricing.swaps_inflation.models import (
    InflationSwapPriceRequest,
    InflationSwapTrade,
)
from quantra_orchestrator.pricing.swaption import md_resolution as swaption_md
from quantra_orchestrator.pricing.swaption.assembler import assemble as assemble_swaption
from quantra_orchestrator.pricing.swaption.engine_io import price_swaption_bundle
from quantra_orchestrator.pricing.swaption.models import SwaptionPriceRequest, SwaptionTrade

# Top-level keys of a saved trade an assembler reads besides ``pricing``.
_MARKET_KEYS: Final[tuple[str, ...]] = (
    "pricing",
    "index_id",
    "indexId",
    "index",
    "indices",
    "swap_indices",
    "swapIndices",
    "use_same_curve",
    "useSameCurve",
    "curve_set_id",
    "curveSetId",
    "curves",
    "snapshot_id",
)


# Product-specific top-level keys an assembler also reads for the market.
_EXTRA_MARKET_KEYS: Final[dict[str, tuple[str, ...]]] = {
    "equity_options": ("spot",),
    "commodity_swaps": ("leg1", "leg2", "common_pricing"),
}


def market_key(kind: str, request: dict[str, Any]) -> str:
    """The grouping key of a saved trade's market (product kind + market keys)."""

    keys = _MARKET_KEYS + _EXTRA_MARKET_KEYS.get(kind, ())
    picked = {k: request[k] for k in keys if k in request}
    if kind == "swaps_inflation":
        # ZCIIS and YYIIS go to different engine RPCs.
        picked["__swap_kind"] = _inflation_kind(request)
    if kind == "commodity_swaps":
        picked = {"__legs": commodity_market_refs(request)}
    return kind + "|" + json.dumps(picked, sort_keys=True, default=str)


@dataclass(frozen=True, slots=True)
class PreparedMarket:
    """One resolved market and what its route passes to the batch callable."""

    resolved: ResolvedMarketData
    shared_inputs: dict[str, Any]


Prepare = Callable[..., Awaitable[PreparedMarket]]
MakeTrade = Callable[[str, str | None, dict[str, Any]], Any]
PriceBundle = Callable[..., Awaitable[Sequence[Any]]]
RequestModel = Callable[[str, date, str, bool], BaseModel]


@dataclass(frozen=True, slots=True)
class BatchProduct:
    kind: str
    prepare: Prepare
    make_trade: MakeTrade
    price: PriceBundle
    request_model: RequestModel
    """The route's request model for one trade by reference (the history row's ``request``)."""


# --------------------------------------------------------------------------- swaps


async def _prepare_swap(
    priced_id: str, *, as_of: date, owner: str, ro: AsyncEngine, md: MdClient, include_flows: bool
) -> PreparedMarket:
    a = await assemble_swap(
        request=IrSwapPriceRequest(
            swap_id=UUID(priced_id), as_of=as_of, include_flows=include_flows
        ),
        owner_uid=owner,
        ro_engine=ro,
    )
    quotes = await swap_md.resolve(curves=a.curves, as_of=as_of, snapshot=a.snapshot, md_client=md)
    a = await with_resolved_fixings(a, as_of=as_of, md_client=md)
    return PreparedMarket(
        ResolvedMarketData(
            as_of=as_of.isoformat(),
            curves=tuple(a.curves),
            quotes=tuple(quotes),
            curve_roles=a.curve_roles(),
            index=a.index,
            include_flows=include_flows,
        ),
        {},
    )


async def _price_swaps(
    engine: EngineClient, items: Sequence[BundleItem[Any]], shared: dict[str, Any]
) -> Sequence[Any]:
    del shared
    return await price_swap_ir_bundle(engine, items, max_trades=None, max_concurrency=1)


# --------------------------------------------------------------------------- bonds


async def _prepare_fixed(
    priced_id: str, *, as_of: date, owner: str, ro: AsyncEngine, md: MdClient, include_flows: bool
) -> PreparedMarket:
    del include_flows
    fb = await assemble_fixed(
        request=FixedBondPriceRequest(bond_id=UUID(priced_id), as_of=as_of),
        owner_uid=owner,
        ro_engine=ro,
    )
    quotes = await bonds_md.resolve(
        curves=[fb.discount_curve], as_of=as_of, snapshot=fb.snapshot, md_client=md
    )
    return PreparedMarket(
        ResolvedMarketData(
            as_of=as_of.isoformat(),
            curves=(fb.discount_curve,),
            quotes=tuple(quotes),
            curve_roles={CurveRole.DISCOUNT: resolved_curve_id(fb.discount_curve)},
        ),
        {},
    )


async def _price_fixed(
    engine: EngineClient, items: Sequence[BundleItem[Any]], shared: dict[str, Any]
) -> Sequence[Any]:
    del shared
    return await price_fixed_bond_bundle(engine, items, max_trades=None, max_concurrency=1)


async def _prepare_floating(
    priced_id: str, *, as_of: date, owner: str, ro: AsyncEngine, md: MdClient, include_flows: bool
) -> PreparedMarket:
    del include_flows
    fl = await assemble_floating(
        request=FloatingBondPriceRequest(bond_id=UUID(priced_id), as_of=as_of),
        owner_uid=owner,
        ro_engine=ro,
    )
    md_curves = collect_curves(fl.discount_curve, fl.projection_curve)
    quotes = await bonds_md.resolve(
        curves=md_curves, as_of=as_of, snapshot=fl.snapshot, md_client=md
    )
    fl = await with_resolved_fixings(fl, as_of=as_of, md_client=md)
    return PreparedMarket(
        ResolvedMarketData(
            as_of=as_of.isoformat(),
            curves=tuple(md_curves),
            quotes=tuple(quotes),
            curve_roles={
                CurveRole.DISCOUNT: resolved_curve_id(fl.discount_curve),
                CurveRole.PROJECTION: resolved_curve_id(fl.projection_curve),
            },
            index=fl.index,
        ),
        {},
    )


async def _price_floating(
    engine: EngineClient, items: Sequence[BundleItem[Any]], shared: dict[str, Any]
) -> Sequence[Any]:
    del shared
    return await price_floating_bond_bundle(engine, items, max_trades=None, max_concurrency=1)


# --------------------------------------------------------------------------- cds


async def _prepare_cds(
    priced_id: str, *, as_of: date, owner: str, ro: AsyncEngine, md: MdClient, include_flows: bool
) -> PreparedMarket:
    del include_flows
    c = await assemble_cds(
        request=CdsPriceRequest(cds_id=UUID(priced_id), as_of=as_of), owner_uid=owner, ro_engine=ro
    )
    quotes = await cds_md.resolve(
        curves=[c.discount_curve], as_of=as_of, snapshot=c.snapshot, md_client=md
    )
    return PreparedMarket(
        ResolvedMarketData(
            as_of=as_of.isoformat(),
            curves=(c.discount_curve,),
            quotes=tuple(quotes),
            curve_roles={CurveRole.DISCOUNT: resolved_curve_id(c.discount_curve)},
            credit_curve=c.credit_curve,
        ),
        # What the route passes to the CDS batch callable.
        {"as_of": as_of.isoformat()},
    )


async def _price_cds(
    engine: EngineClient, items: Sequence[BundleItem[Any]], shared: dict[str, Any]
) -> Sequence[Any]:
    return await price_cds_bundle(engine, items, shared, max_trades=None, max_concurrency=1)


# --------------------------------------------------------------------------- swaptions


async def _prepare_swaption(
    priced_id: str, *, as_of: date, owner: str, ro: AsyncEngine, md: MdClient, include_flows: bool
) -> PreparedMarket:
    del include_flows
    s = await assemble_swaption(
        request=SwaptionPriceRequest(swaption_id=UUID(priced_id), as_of=as_of),
        owner_uid=owner,
        ro_engine=ro,
    )
    quotes = await swaption_md.resolve(
        curves=s.curves, vol_surface=s.vol_surface, as_of=as_of, snapshot=s.snapshot, md_client=md
    )
    s = await with_resolved_fixings(s, as_of=as_of, md_client=md)
    return PreparedMarket(
        ResolvedMarketData(
            as_of=as_of.isoformat(),
            curves=tuple(s.curves),
            quotes=tuple(quotes),
            curve_roles=s.curve_roles(),
            index=s.index,
            vol_surfaces=(s.vol_surface,),
            models=(s.swaption_model,),
        ),
        {},
    )


async def _price_swaptions(
    engine: EngineClient, items: Sequence[BundleItem[Any]], shared: dict[str, Any]
) -> Sequence[Any]:
    del shared
    return await price_swaption_bundle(engine, items, max_trades=None, max_concurrency=1)


# --------------------------------------------------------------------------- registry


# --------------------------------------------------------------------------- equity options


async def _prepare_equity(
    priced_id: str, *, as_of: date, owner: str, ro: AsyncEngine, md: MdClient, include_flows: bool
) -> PreparedMarket:
    del include_flows
    e = await assemble_equity(
        request=EquityOptionPriceRequest(equity_option_id=UUID(priced_id), as_of=as_of),
        owner_uid=owner,
        ro_engine=ro,
    )
    quotes = await equity_md.resolve(
        curves=[e.discount_curve, e.dividend_curve],
        vol_surface=e.vol_surface,
        spot=e.spot,
        as_of=as_of,
        snapshot=e.snapshot,
        md_client=md,
        snapshot_version=(e.snapshot.version_etag if e.snapshot else None),
    )
    return PreparedMarket(
        ResolvedMarketData(
            as_of=as_of.isoformat(),
            curves=(e.discount_curve, e.dividend_curve),
            quotes=tuple(quotes),
            curve_roles={
                CurveRole.DISCOUNT: resolved_curve_id(e.discount_curve),
                CurveRole.DIVIDEND: resolved_curve_id(e.dividend_curve),
            },
            vol_surfaces=(e.vol_surface,),
            spot=e.spot,
        ),
        {},
    )


def _one_market(items: Sequence[BundleItem[Any]]) -> Any:  # noqa: ANN401 -- a market
    """The market of a run's request (a request of a run prices ONE market)."""

    market = items[0].market
    if any(item.market is not market for item in items):
        msg = "a run request of a single-market product mixes markets"
        raise RuntimeError(msg)
    return market


async def _price_equity(
    engine: EngineClient, items: Sequence[BundleItem[Any]], shared: dict[str, Any]
) -> Sequence[Any]:
    return await price_equity_option_batch(
        engine,
        EngineBatch(trades=tuple(i.trade for i in items), shared_inputs=shared),
        resolved=_one_market(items),
    )


# --------------------------------------------------------------------------- inflation swaps


async def _prepare_inflation(
    priced_id: str, *, as_of: date, owner: str, ro: AsyncEngine, md: MdClient, include_flows: bool
) -> PreparedMarket:
    s = await assemble_inflation(
        request=InflationSwapPriceRequest(swap_id=UUID(priced_id), as_of=as_of),
        owner_uid=owner,
        ro_engine=ro,
    )
    quotes = await inflation_md.resolve(
        nominal_curve=s.nominal_curve,
        inflation_curve=s.inflation_curve,
        as_of=as_of,
        snapshot=s.snapshot,
        md_client=md,
        snapshot_version=(s.snapshot.version_etag if s.snapshot else None),
    )
    return PreparedMarket(
        ResolvedMarketData(
            as_of=as_of.isoformat(),
            curves=(s.nominal_curve,),
            quotes=tuple(quotes),
            curve_roles={
                CurveRole.NOMINAL: resolved_curve_id(s.nominal_curve),
                CurveRole.INFLATION: resolved_curve_id(s.inflation_curve),
            },
            inflation_curve=s.inflation_curve,
            inflation_index=s.inflation_index,
        ),
        # The route's shared inputs: the ZCIIS / YYIIS RPC discriminator and
        # the run's include_flows (the engine flag; the legs' flows come back).
        {"swap_kind": s.swap_kind, "include_flows": include_flows},
    )


async def _price_inflation(
    engine: EngineClient, items: Sequence[BundleItem[Any]], shared: dict[str, Any]
) -> Sequence[Any]:
    return await price_swap_inflation_batch(
        engine,
        EngineBatch(trades=tuple(i.trade for i in items), shared_inputs=shared),
        resolved=_one_market(items),
    )


def _inflation_kind(request: dict[str, Any]) -> str:
    """The trade's ZCIIS / YYIIS kind as the assembler reads it (a market-key part)."""

    explicit = request.get("swap_kind")
    if explicit is not None:
        return str(explicit)
    for entry in request.get("swaps") or []:
        if isinstance(entry, dict):
            if "year_on_year_inflation_swap" in entry:
                return "year_on_year"
            if "zero_coupon_inflation_swap" in entry:
                return "zero_coupon"
    return "zero_coupon"


# --------------------------------------------------------------------------- fx forwards


async def _prepare_fx(
    priced_id: str, *, as_of: date, owner: str, ro: AsyncEngine, md: MdClient, include_flows: bool
) -> PreparedMarket:
    del include_flows
    f = await assemble_fx(
        request=FxForwardPriceRequest(fx_forward_id=UUID(priced_id), as_of=as_of),
        owner_uid=owner,
        ro_engine=ro,
    )
    quotes = await fx_md.resolve(
        curves=f.curves,
        fx_spots=f.fx_spots,
        as_of=as_of,
        snapshot=f.snapshot,
        md_client=md,
        snapshot_version=(f.snapshot.version_etag if f.snapshot else None),
    )
    f = await with_resolved_fixings(f, as_of=as_of, md_client=md)
    return PreparedMarket(
        ResolvedMarketData(
            as_of=as_of.isoformat(),
            curves=tuple(f.curves),
            quotes=tuple(quotes),
            indices=tuple(f.indices),
            fx_spots=tuple(f.fx_spots),
        ),
        {},
    )


async def _price_fx(
    engine: EngineClient, items: Sequence[BundleItem[Any]], shared: dict[str, Any]
) -> Sequence[Any]:
    return await price_fx_forward_batch(
        engine,
        EngineBatch(trades=tuple(i.trade for i in items), shared_inputs=shared),
        resolved=_one_market(items),
    )


# --------------------------------------------------------------------------- commodity swaps


async def _prepare_commodity(
    priced_id: str, *, as_of: date, owner: str, ro: AsyncEngine, md: MdClient, include_flows: bool
) -> PreparedMarket:
    trade = await commodity_service.load_swap(ro, owner, UUID(priced_id))
    prepared = await swap_pricing.prepare_swap_market(
        trade, as_of=as_of, owner_uid=owner, ro_engine=ro, md_client=md
    )
    # Not a ResolvedMarketData: the commodity route's own prepared market.
    return PreparedMarket(cast("ResolvedMarketData", prepared), {"include_flows": include_flows})


async def _price_commodity(
    engine: EngineClient, items: Sequence[BundleItem[Any]], shared: dict[str, Any]
) -> Sequence[Any]:
    prepared = cast("swap_pricing.PreparedSwapMarket", _one_market(items))
    return await swap_pricing.price_swaps(
        engine,
        prepared,
        [i.trade for i in items],
        include_flows=bool(shared.get("include_flows")),
    )


def _commodity_trade(pid: str, name: str | None, request: dict[str, Any]) -> CommoditySwapTrade:
    del pid, name
    return CommoditySwapTrade.model_validate(
        {
            "leg1": request.get("leg1"),
            "leg2": request.get("leg2"),
            "common_pricing": bool(request.get("common_pricing") or False),
        }
    )


# --------------------------------------------------------------------------- registry


def _commodity_request(pid: str, as_of: date, snap: str, flows: bool) -> BaseModel:
    return CommoditySwapPriceRequest(
        commodity_swap_id=UUID(pid), as_of=as_of, market_snapshot_id=UUID(snap), include_flows=flows
    )


def _swap_request(pid: str, as_of: date, snap: str, flows: bool) -> BaseModel:
    return IrSwapPriceRequest(
        swap_id=UUID(pid), as_of=as_of, market_snapshot_id=UUID(snap), include_flows=flows
    )


def _equity_request(pid: str, as_of: date, snap: str, flows: bool) -> BaseModel:
    del flows
    return EquityOptionPriceRequest(
        equity_option_id=UUID(pid), as_of=as_of, market_snapshot_id=UUID(snap)
    )


def _inflation_request(pid: str, as_of: date, snap: str, flows: bool) -> BaseModel:
    return InflationSwapPriceRequest(
        swap_id=UUID(pid), as_of=as_of, market_snapshot_id=UUID(snap), include_flows=flows
    )


def _fx_request(pid: str, as_of: date, snap: str, flows: bool) -> BaseModel:
    del flows
    return FxForwardPriceRequest(
        fx_forward_id=UUID(pid), as_of=as_of, market_snapshot_id=UUID(snap)
    )


def _fixed_request(pid: str, as_of: date, snap: str, flows: bool) -> BaseModel:
    del flows
    return FixedBondPriceRequest(bond_id=UUID(pid), as_of=as_of, market_snapshot_id=UUID(snap))


def _floating_request(pid: str, as_of: date, snap: str, flows: bool) -> BaseModel:
    del flows
    return FloatingBondPriceRequest(bond_id=UUID(pid), as_of=as_of, market_snapshot_id=UUID(snap))


def _cds_request(pid: str, as_of: date, snap: str, flows: bool) -> BaseModel:
    del flows
    return CdsPriceRequest(cds_id=UUID(pid), as_of=as_of, market_snapshot_id=UUID(snap))


def _swaption_request(pid: str, as_of: date, snap: str, flows: bool) -> BaseModel:
    del flows
    return SwaptionPriceRequest(swaption_id=UUID(pid), as_of=as_of, market_snapshot_id=UUID(snap))


BATCH_PRODUCTS: Final[dict[str, BatchProduct]] = {
    "swaps_ir": BatchProduct(
        "swaps_ir",
        _prepare_swap,
        lambda i, n, r: IrSwapTrade(swap_id=UUID(i), name=n, swap=r),
        _price_swaps,
        _swap_request,
    ),
    "bonds_fixed": BatchProduct(
        "bonds_fixed",
        _prepare_fixed,
        lambda i, n, r: FixedBondTrade(bond_id=UUID(i), name=n, bond=r),
        _price_fixed,
        _fixed_request,
    ),
    "bonds_floating": BatchProduct(
        "bonds_floating",
        _prepare_floating,
        lambda i, n, r: FloatingBondTrade(bond_id=UUID(i), name=n, bond=r),
        _price_floating,
        _floating_request,
    ),
    "cds": BatchProduct(
        "cds",
        _prepare_cds,
        lambda i, n, r: CdsTrade(cds_id=UUID(i), name=n, cds=r),
        _price_cds,
        _cds_request,
    ),
    "swaptions": BatchProduct(
        "swaptions",
        _prepare_swaption,
        lambda i, n, r: SwaptionTrade(swaption_id=UUID(i), name=n, swaption=r),
        _price_swaptions,
        _swaption_request,
    ),
    "equity_options": BatchProduct(
        "equity_options",
        _prepare_equity,
        lambda i, n, r: EquityOptionTrade(equity_option_id=UUID(i), name=n, equity_option=r),
        _price_equity,
        _equity_request,
    ),
    "swaps_inflation": BatchProduct(
        "swaps_inflation",
        _prepare_inflation,
        lambda i, n, r: InflationSwapTrade(swap_id=UUID(i), name=n, swap=r),
        _price_inflation,
        _inflation_request,
    ),
    "fx_forwards": BatchProduct(
        "fx_forwards",
        _prepare_fx,
        lambda i, n, r: FxForwardTrade(fx_forward_id=UUID(i), name=n, fx_forward=r),
        _price_fx,
        _fx_request,
    ),
    "commodity_swaps": BatchProduct(
        "commodity_swaps",
        _prepare_commodity,
        _commodity_trade,
        _price_commodity,
        _commodity_request,
    ),
}


# Batch size cap of products whose trades are expensive to price (a Bermudan on a
# Hull-White lattice takes milliseconds, not microseconds): small batches spread
# them over the engine's workers. A run's ``batch_size`` above the cap is lowered.
BATCH_CAPS: Final[dict[str, int]] = {"swaptions": 50}

# Planned first: an expensive task started last would be the run's tail.
HEAVY_KINDS: Final[tuple[str, ...]] = ("swaptions",)


def batch_size_for(kind: str, batch_size: int) -> int:
    return max(1, min(batch_size, BATCH_CAPS.get(kind, batch_size)))


def split_result(
    result: dict[str, Any], *, include_flows: bool
) -> tuple[float | None, dict[str, Any], dict[str, Any] | None]:
    """``(npv, measures, flows)`` of one decoded result.

    Measures = every non-null field of the result except ``npv`` and the cash
    flows (fair rate / spread, prices, accrued, greeks, leg NPVs, extras...).
    Flows = the fields named ``*flow*``, kept only with ``include_flows``.
    """

    npv_raw = result.get("npv")
    npv = float(npv_raw) if isinstance(npv_raw, int | float) else None
    measures: dict[str, Any] = {}
    flows: dict[str, Any] = {}
    for key, value in result.items():
        if key == "npv" or value is None:
            continue
        if "flow" in key:
            flows[key] = value
        else:
            measures[key] = value
    return npv, measures, (flows if include_flows and flows else None)


__all__ = [
    "BATCH_CAPS",
    "BATCH_PRODUCTS",
    "HEAVY_KINDS",
    "BatchProduct",
    "PreparedMarket",
    "batch_size_for",
    "market_key",
    "split_result",
]
