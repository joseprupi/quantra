"""Market bundles: many trades on different resolved markets in one engine request.

Pins the contract of :mod:`quantra_orchestrator.pricing.market_bundle` and the
per-product ``price_<product>_bundle`` callables (swap_ir exercised here):

* a bundle of one market sends exactly the bytes the single-market builder
  sends (so its numbers cannot move);
* markets with distinct ids merge into one request, each trade keeping its
  own curve references; results come back in input order;
* a conflicting id (same curve id, two definitions) or a different RPC
  (IBOR vs overnight) splits the requests;
* ``max_trades`` chunks a bundle; each request carries only the markets its
  trades use;
* ``merge_fb`` unions id registries and refuses a scalar set on one side only.
"""

from __future__ import annotations

import asyncio
import uuid
from collections.abc import Callable, Sequence

import pytest

from quantra_common.engine_client import (
    EngineClient,
    EngineClientConfig,
    EngineRpc,
    StubEngineClient,
)
from quantra_common.engine_client._generated.quantra.PriceCDSRequest import PriceCDSRequest
from quantra_common.engine_client._generated.quantra.PriceFixedRateBondRequest import (
    PriceFixedRateBondRequest,
)
from quantra_common.engine_client._generated.quantra.PriceFloatingRateBondRequest import (
    PriceFloatingRateBondRequest,
)
from quantra_common.engine_client._generated.quantra.PriceOisSwapRequest import (
    PriceOisSwapRequest,
)
from quantra_common.engine_client._generated.quantra.PriceSwaptionRequest import (
    PriceSwaptionRequest,
)
from quantra_common.engine_client._generated.quantra.PriceVanillaSwapRequest import (
    PriceVanillaSwapRequest,
)
from quantra_common.engine_client._generated.quantra.RatesMarketData import RatesMarketDataT
from quantra_common.engine_client._generated.quantra.TermStructure import TermStructureT
from quantra_orchestrator.pricing._translator import CurveRole, ResolvedMarketData
from quantra_orchestrator.pricing.bonds.engine_io import (
    build_fixed_bond_request,
    build_floating_bond_request,
    price_fixed_bond_bundle,
    price_floating_bond_bundle,
)
from quantra_orchestrator.pricing.cds.engine_io import build_cds_request, price_cds_bundle
from quantra_orchestrator.pricing.concurrency import EngineBatch, OneTradePerCall, execute
from quantra_orchestrator.pricing.market_bundle import (
    BundleItem,
    MergeConflictError,
    merge_fb,
    plan_bundle_requests,
)
from quantra_orchestrator.pricing.swap_ir.engine_io import (
    SWAP_IR_ENGINE_RPC,
    SWAP_IR_OIS_ENGINE_RPC,
    build_swap_ir_request,
    build_swap_ir_request_object,
    price_swap_ir_bundle,
    swap_ir_engine_rpc,
)
from quantra_orchestrator.pricing.swap_ir.models import IrSwapTrade, ResolvedIndex
from quantra_orchestrator.pricing.swaption.engine_io import (
    build_swaption_request,
    price_swaption_bundle,
)

from . import test_bonds_engine_io as bonds_io_t
from . import test_cds_engine_io as cds_io_t
from . import test_swaption_engine_io as swaption_io_t
from .test_swap_ir_engine_io import (
    _deposit_point,
    _euribor_6m,
    _make_response_bytes,
    _quote,
    _resolved_curve,
    _trade,
)


def _market(
    curve_id: uuid.UUID, *, rate: float = 0.04, index: ResolvedIndex | None = None
) -> ResolvedMarketData:
    curve = _resolved_curve(curve_id, points=[_deposit_point(quote_id=None, rate=rate)])
    return ResolvedMarketData(
        as_of="2026-05-13",
        curves=(curve,),
        quotes=(_quote(),),
        curve_roles={CurveRole.DISCOUNT: str(curve_id)},
        index=index or _euribor_6m(),
        include_flows=False,
    )


def _estr() -> ResolvedIndex:
    return ResolvedIndex(
        id=None,
        name="ESTR",
        kind="Overnight",
        currency="EUR",
        calendar="TARGET",
        day_counter="Actual360",
        body={"index_type": "Overnight", "tenor": {"n": 1, "unit": "Days"}, "fixing_days": 0},
    )


def _swap(i: int) -> IrSwapTrade:
    return _trade(f"t-{i}", notional=1_000_000.0 + i)


class _EchoEngine(EngineClient):
    """Answers each swap with ``npv = notional``; records every call."""

    def __init__(self) -> None:
        self.calls: list[tuple[EngineRpc, bytes]] = []

    async def call(self, rpc: EngineRpc, request_bytes: bytes) -> bytes:
        self.calls.append((rpc, request_bytes))
        root_cls = PriceOisSwapRequest if rpc is SWAP_IR_OIS_ENGINE_RPC else PriceVanillaSwapRequest
        root = root_cls.GetRootAs(request_bytes, 0)
        npvs = []
        for i in range(root.SwapsLength()):
            item = root.Swaps(i)
            swap = item.OisSwap() if rpc is SWAP_IR_OIS_ENGINE_RPC else item.VanillaSwap()
            leg = swap.Legs(0) if hasattr(swap, "Legs") else swap.FixedLeg()
            npvs.append(float(leg.Notional()))
        return _make_response_bytes(npvs)

    async def close(self) -> None:
        return None


def _discount_ids(request_bytes: bytes) -> list[str]:
    root = PriceVanillaSwapRequest.GetRootAs(request_bytes, 0)
    return [
        root.Swaps(i).VanillaSwap().FixedLeg().DiscountingCurve().decode()
        for i in range(root.SwapsLength())
    ]


def _curve_ids(request_bytes: bytes) -> list[str]:
    rates = PriceVanillaSwapRequest.GetRootAs(request_bytes, 0).Pricing().Rates()
    return [rates.Curves(i).Id().decode() for i in range(rates.CurvesLength())]


async def test_one_market_bundle_is_byte_identical_to_the_single_market_request() -> None:
    market = _market(uuid.uuid4())
    trades = [_swap(i) for i in range(3)]
    engine = _EchoEngine()
    results = await price_swap_ir_bundle(engine, [BundleItem(t, market) for t in trades])
    assert [r.npv for r in results] == [1_000_000.0, 1_000_001.0, 1_000_002.0]
    assert len(engine.calls) == 1
    assert engine.calls[0] == (SWAP_IR_ENGINE_RPC, build_swap_ir_request(trades, resolved=market))


async def test_two_markets_share_one_request_and_keep_their_own_curves() -> None:
    eur, usd = uuid.uuid4(), uuid.uuid4()
    market_a, market_b = _market(eur, rate=0.03), _market(usd, rate=0.05)
    # Interleaved on purpose: results must come back in input order.
    items = [BundleItem(_swap(i), market_a if i % 2 == 0 else market_b) for i in range(6)]
    engine = _EchoEngine()
    results = await price_swap_ir_bundle(engine, items)
    assert [r.npv for r in results] == [1_000_000.0 + i for i in range(6)]
    assert len(engine.calls) == 1
    request = engine.calls[0][1]
    assert sorted(_curve_ids(request)) == sorted([str(eur), str(usd)])
    # Market by market inside the request: a's three swaps, then b's.
    assert _discount_ids(request) == [str(eur)] * 3 + [str(usd)] * 3


async def test_same_curve_id_with_two_definitions_splits_the_request() -> None:
    curve_id = uuid.uuid4()
    market_a, market_b = _market(curve_id, rate=0.03), _market(curve_id, rate=0.05)
    items = [BundleItem(_swap(0), market_a), BundleItem(_swap(1), market_b)]
    engine = _EchoEngine()
    results = await price_swap_ir_bundle(engine, items)
    assert [r.npv for r in results] == [1_000_000.0, 1_000_001.0]
    assert len(engine.calls) == 2
    assert engine.calls[0][1] == build_swap_ir_request([items[0].trade], resolved=market_a)
    assert engine.calls[1][1] == build_swap_ir_request([items[1].trade], resolved=market_b)


def _build(trades: Sequence[IrSwapTrade], market: ResolvedMarketData) -> tuple[EngineRpc, object]:
    return swap_ir_engine_rpc(market), build_swap_ir_request_object(trades, resolved=market)


def test_ibor_and_overnight_markets_go_to_their_own_rpc() -> None:
    market_ibor = _market(uuid.uuid4())
    market_on = _market(uuid.uuid4(), index=_estr())
    assert swap_ir_engine_rpc(market_on) is SWAP_IR_OIS_ENGINE_RPC
    items = [BundleItem(_swap(0), market_on), BundleItem(_swap(1), market_ibor)]
    planned = plan_bundle_requests(
        items,
        build=lambda trades, m: (
            swap_ir_engine_rpc(m),
            build_swap_ir_request_object(trades, resolved=m),
        ),
        trades_attr="swaps",
    )
    assert [p.rpc for p in planned] == [SWAP_IR_OIS_ENGINE_RPC, SWAP_IR_ENGINE_RPC]
    assert [p.positions for p in planned] == [[0], [1]]


async def test_max_trades_chunks_a_bundle_with_only_the_markets_each_chunk_uses() -> None:
    a, b = uuid.uuid4(), uuid.uuid4()
    market_a, market_b = _market(a), _market(b, rate=0.05)
    items = [BundleItem(_swap(i), market_a) for i in range(3)] + [
        BundleItem(_swap(i), market_b) for i in range(3, 5)
    ]
    planned = plan_bundle_requests(
        items,
        build=lambda trades, m: (
            swap_ir_engine_rpc(m),
            build_swap_ir_request_object(trades, resolved=m),
        ),
        trades_attr="swaps",
        max_trades=2,
    )
    assert [p.positions for p in planned] == [[0, 1], [2, 3], [4]]
    assert [p.markets for p in planned] == [1, 2, 1]
    assert [[c.id for c in p.request.pricing.rates.curves] for p in planned] == [
        [str(a)],
        [str(a), str(b)],
        [str(b)],
    ]
    engine = _EchoEngine()
    results = await price_swap_ir_bundle(engine, items, max_trades=2)
    assert [r.npv for r in results] == [1_000_000.0 + i for i in range(5)]
    assert len(engine.calls) == 3


async def test_empty_bundle_sends_nothing() -> None:
    engine = _EchoEngine()
    assert await price_swap_ir_bundle(engine, []) == []
    assert engine.calls == []


def _curve(curve_id: str, interpolator: int = 0) -> TermStructureT:
    curve = TermStructureT()
    curve.id = curve_id
    curve.interpolator = interpolator
    return curve


def test_merge_fb_unions_registries_by_id() -> None:
    a, b = RatesMarketDataT(), RatesMarketDataT()
    shared = _curve("shared")
    a.curves = [shared, _curve("a")]
    b.curves = [_curve("shared"), _curve("b")]
    merged = merge_fb(a, b)
    assert [c.id for c in merged.curves] == ["shared", "a", "b"]
    assert merged is not a
    assert [c.id for c in a.curves] == ["shared", "a"]  # inputs untouched
    assert merge_fb(a, a) is a


def test_merge_fb_refuses_one_id_with_two_definitions() -> None:
    a, b = RatesMarketDataT(), RatesMarketDataT()
    a.curves = [_curve("x", 1)]
    b.curves = [_curve("x", 2)]
    with pytest.raises(MergeConflictError):
        merge_fb(a, b)


def test_merge_fb_refuses_a_field_set_on_one_side_only() -> None:
    a, b = _curve("x"), _curve("x")
    b.dayCounter = 3
    with pytest.raises(MergeConflictError):
        merge_fb(a, b)


def test_merge_fb_treats_an_absent_list_as_empty() -> None:
    a, b = RatesMarketDataT(), RatesMarketDataT()
    b.curves = [_curve("b")]
    assert [c.id for c in merge_fb(a, b).curves] == ["b"]
    assert merge_fb(b, a) is b


# ---------------------------------------------------------------------------
# execute(): max_concurrency
# ---------------------------------------------------------------------------


async def test_execute_keeps_at_most_max_concurrency_calls_in_flight() -> None:
    in_flight = 0
    peak = 0

    async def price_batch(_eng: EngineClient, batch: EngineBatch[int]) -> Sequence[int]:
        nonlocal in_flight, peak
        in_flight += 1
        peak = max(peak, in_flight)
        await asyncio.sleep(0.01)
        in_flight -= 1
        return list(batch.trades)

    engine = StubEngineClient(EngineClientConfig(address="stub"))
    out = await execute(
        OneTradePerCall(), engine, list(range(20)), price_batch=price_batch, max_concurrency=3
    )
    assert out == list(range(20))
    assert peak == 3


async def test_execute_rejects_a_zero_concurrency_limit() -> None:
    async def price_batch(_eng: EngineClient, batch: EngineBatch[int]) -> Sequence[int]:
        return list(batch.trades)

    engine = StubEngineClient(EngineClientConfig(address="stub"))
    with pytest.raises(ValueError, match="max_concurrency"):
        await execute(OneTradePerCall(), engine, [1], price_batch=price_batch, max_concurrency=0)


# ---------------------------------------------------------------------------
# The other products: one market = today's bytes; two markets = one request
# ---------------------------------------------------------------------------


class _CannedEngine(EngineClient):
    """Records calls; answers with ``respond(n)`` for a request of ``n`` trades."""

    def __init__(self, respond: Callable[[int], bytes], count: Callable[[bytes], int]) -> None:
        self.calls: list[tuple[EngineRpc, bytes]] = []
        self._respond = respond
        self._count = count

    async def call(self, rpc: EngineRpc, request_bytes: bytes) -> bytes:
        self.calls.append((rpc, request_bytes))
        return self._respond(self._count(request_bytes))

    async def close(self) -> None:
        return None


async def test_fixed_bond_bundle() -> None:
    a, b = bonds_io_t._fixed_resolved(), bonds_io_t._fixed_resolved()
    trades = [bonds_io_t._fixed_trade(f"b-{i}") for i in range(4)]
    engine = _CannedEngine(
        lambda n: bonds_io_t._fixed_response_bytes([float(i) for i in range(n)]),
        lambda raw: PriceFixedRateBondRequest.GetRootAs(raw, 0).BondsLength(),
    )
    await price_fixed_bond_bundle(engine, [BundleItem(t, a) for t in trades[:2]])
    assert engine.calls[-1][1] == build_fixed_bond_request(trades[:2], resolved=a)
    items = [BundleItem(trades[0], a), BundleItem(trades[1], b), BundleItem(trades[2], a)]
    results = await price_fixed_bond_bundle(engine, items)
    assert len(engine.calls) == 2
    assert len(results) == 3
    # a's trades first (positions 0, 2), then b's (position 1).
    assert [r.npv for r in results] == [0.0, 2.0, 1.0]


async def test_floating_bond_bundle_single_market_bytes() -> None:
    market = bonds_io_t._floating_resolved()
    trades = [bonds_io_t._floating_trade(f"f-{i}") for i in range(2)]
    engine = _CannedEngine(
        lambda n: bonds_io_t._floating_response_bytes([1.0] * n),
        lambda raw: PriceFloatingRateBondRequest.GetRootAs(raw, 0).BondsLength(),
    )
    await price_floating_bond_bundle(engine, [BundleItem(t, market) for t in trades])
    assert engine.calls == [
        (EngineRpc.PRICE_FLOATING_RATE_BOND, build_floating_bond_request(trades, resolved=market))
    ]


async def test_cds_bundle() -> None:
    a, b = cds_io_t._resolved(), cds_io_t._resolved()
    shared = {"as_of": "2026-05-13"}
    trades = [cds_io_t._cds_trade(f"c-{i}") for i in range(3)]
    engine = _CannedEngine(
        lambda n: cds_io_t._cds_response_bytes([float(i) for i in range(n)]),
        lambda raw: PriceCDSRequest.GetRootAs(raw, 0).CdsListLength(),
    )
    await price_cds_bundle(engine, [BundleItem(t, a) for t in trades], shared)
    assert engine.calls[-1][1] == build_cds_request(trades, shared, resolved=a)
    results = await price_cds_bundle(
        engine, [BundleItem(trades[0], a), BundleItem(trades[1], b)], shared
    )
    assert len(engine.calls) == 2
    assert [r.npv for r in results] == [0.0, 1.0]
    credit = PriceCDSRequest.GetRootAs(engine.calls[-1][1], 0).Pricing().Credit()
    assert credit.CreditCurvesLength() == 2


async def test_swaption_bundle_single_market_bytes() -> None:
    market = swaption_io_t._resolved()
    trades = [swaption_io_t._trade(f"s-{i}") for i in range(2)]
    engine = _CannedEngine(
        lambda n: swaption_io_t._make_response_bytes([1.0] * n),
        lambda raw: PriceSwaptionRequest.GetRootAs(raw, 0).SwaptionsLength(),
    )
    results = await price_swaption_bundle(engine, [BundleItem(t, market) for t in trades])
    assert [r.npv for r in results] == [1.0, 1.0]
    assert engine.calls == [
        (EngineRpc.PRICE_SWAPTION, build_swaption_request(trades, resolved=market))
    ]
