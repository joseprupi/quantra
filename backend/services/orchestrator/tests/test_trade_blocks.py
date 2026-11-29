"""Stored trade blocks (``RUN_TRADE_BLOCKS``): assembly, in-place quote patching, the switch."""

from __future__ import annotations

import dataclasses
import re
import uuid
from collections.abc import Sequence
from typing import Any, cast

import pytest

from quantra_common.engine_client._generated.quantra.PriceVanillaSwapRequest import (
    PriceVanillaSwapRequest,
    PriceVanillaSwapRequestT,
)
from quantra_orchestrator.pricing._translator import ResolvedMarketData
from quantra_orchestrator.pricing.market_bundle import pack_request
from quantra_orchestrator.pricing.swap_ir.engine_io import build_swap_ir_request_object
from quantra_orchestrator.pricing.swap_ir.models import IrSwapTrade
from quantra_orchestrator.runs import engine_batch, fb_blocks, trade_blocks
from quantra_orchestrator.runs.chunking import CostModel
from quantra_orchestrator.runs.executor import CountingEngineClient, ProductStats
from quantra_orchestrator.runs.products import PreparedMarket

from .test_runs_unit import _coded, _entries, _executor, _FakeProduct, _Result
from .test_swap_ir_engine_io import _deposit_point, _quote, _resolved, _resolved_curve, _trade

_CURVE_ID = uuid.UUID("6a4b0c61-0d3e-4f55-9a1e-2b7f3c9d8e01")


def _market(value: float = 0.0425) -> ResolvedMarketData:
    curve = _resolved_curve(_CURVE_ID, points=[_deposit_point(quote_id="USD.IRS.1Y")])
    return _resolved(curves=[curve], quotes=[_quote(value=value)])


def _trades() -> list[IrSwapTrade]:
    return [
        _trade(name=f"t-{i}", notional=1_000_000.0 + i, fixed_rate=0.03 + i / 1000)
        for i in range(5)
    ]


def _unpacked(data: bytes) -> bytes:
    """Decode a request and pack it again the normal way (a layout-free comparison)."""

    root = PriceVanillaSwapRequest.GetRootAs(data, 0)
    return pack_request(PriceVanillaSwapRequestT.InitFromObj(root))


def _tpl(market: ResolvedMarketData) -> fb_blocks.Template:
    root = build_swap_ir_request_object([], resolved=market)
    return fb_blocks.template("PriceVanillaSwap", root, "swaps")


def test_blocks_are_aligned() -> None:
    request = build_swap_ir_request_object(_trades(), resolved=_market())
    for obj in request.swaps:
        block = fb_blocks.pack_trade(obj)
        assert len(block.data) % 8 == 0
        assert 0 < block.table_offset <= len(block.data)
        assert block.type_name == "quantra.PriceVanillaSwap"


@pytest.mark.parametrize("price_only", [False, True])
def test_assembled_request_reads_as_the_normal_one(price_only: bool) -> None:
    market = _market()
    full = build_swap_ir_request_object(_trades(), resolved=market)
    tpl = _tpl(market)
    blocks = [fb_blocks.pack_trade(o) for o in full.swaps]
    data = fb_blocks.assemble(tpl, blocks, price_only=price_only)
    fb_blocks.verify("PriceVanillaSwap", data)
    if price_only:
        full.priceOnly = True
    normal = pack_request(full)
    assert data != normal  # another layout ...
    # ... the same request (the market placeholder of assemble_request aside).
    got = PriceVanillaSwapRequestT.InitFromObj(PriceVanillaSwapRequest.GetRootAs(data, 0))
    want = PriceVanillaSwapRequestT.InitFromObj(PriceVanillaSwapRequest.GetRootAs(normal, 0))
    assert pack_request(got) == pack_request(want)
    assert got.priceOnly is price_only


def test_template_keeps_the_root_fields() -> None:
    root = build_swap_ir_request_object([], resolved=_market())
    root.includeFlows = True
    tpl = fb_blocks.template("PriceVanillaSwap", root, "swaps")
    assert tpl.method == "vanilla_swap"
    assert tpl.fields["includeFlows"] is True
    assert "swaps" not in tpl.fields
    assert "pricing" not in tpl.fields
    assert tpl.market is not None
    assert tpl.slots


@pytest.mark.parametrize("new_value", [0.0435, 0.0, -0.001])
def test_patched_quote_equals_a_rebuilt_market(new_value: float) -> None:
    def pricing(value: float) -> Any:
        return build_swap_ir_request_object([], resolved=_market(value)).pricing

    tpl = _tpl(_market(0.0425))
    paths = fb_blocks.find_values(tpl, pricing(7777.0), {"q": 7777.0})
    assert paths is not None
    # A linked quote's value is written inline into its curve point.
    assert paths["q"] == f"rates.curves[{_CURVE_ID}].points[0].point.rate"
    patched = fb_blocks.patch_market(tpl, {paths["q"]: new_value})
    rebuilt = _tpl(_market(new_value)).market
    assert rebuilt is not None
    assert patched.data == rebuilt.data  # incl. exactly 0.0 (ForceDefaults)


def test_switch_store_by_default(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv(trade_blocks.ENV, raising=False)
    assert trade_blocks.mode() == "store"
    assert trade_blocks.enabled("swaps_ir")
    monkeypatch.setenv(trade_blocks.ENV, "off")
    assert not trade_blocks.enabled("cds")
    monkeypatch.setenv(trade_blocks.ENV, "bogus")
    assert trade_blocks.mode() == "store"


def test_engine_schema_mismatch_falls_back_to_off(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv(trade_blocks.ENV, "store")
    try:
        trade_blocks.set_engine_schema("0" * 64)
        assert trade_blocks.mode() == "off"
        assert not trade_blocks.enabled("swaps_ir")
        reason = trade_blocks.mode_reason()
        assert reason is not None
        assert reason.startswith("engine_schema_mismatch")
        trade_blocks.set_engine_schema(None)
        assert trade_blocks.mode() == "off"
        assert str(trade_blocks.mode_reason()).startswith("engine_schema_unknown")
        trade_blocks.set_engine_schema(trade_blocks.SCHEMA_HASH)
        assert trade_blocks.mode() == "store"
        assert trade_blocks.mode_reason() is None
        monkeypatch.setenv(trade_blocks.ENV, "off")
        trade_blocks.set_engine_schema("0" * 64)
        assert trade_blocks.mode_reason() is None  # off was asked
    finally:
        trade_blocks.reset_engine_schema()


def test_schema_key_is_the_client_schema_hash() -> None:
    from quantra_orchestrator._vendor.quantra_client import SCHEMA_HASH  # noqa: PLC0415

    assert trade_blocks.SCHEMA_HASH == SCHEMA_HASH
    assert f"schema-{SCHEMA_HASH}|" in trade_blocks.SCHEMA_KEY


async def test_check_engine_schema_reads_meta(monkeypatch: pytest.MonkeyPatch) -> None:
    class _Resp:
        def __init__(self, body: dict[str, Any]) -> None:
            self.body = body

        def raise_for_status(self) -> None:
            return None

        def json(self) -> dict[str, Any]:
            return self.body

    bodies: list[dict[str, Any]] = [{"schema_hash": trade_blocks.SCHEMA_HASH}, {}]

    class _Client:
        def __init__(self, **_kw: Any) -> None:
            pass

        async def __aenter__(self) -> _Client:
            return self

        async def __aexit__(self, *_a: object) -> None:
            return None

        async def get(self, url: str) -> _Resp:
            assert url == "http://engine:8080/meta"
            return _Resp(bodies.pop(0))

    monkeypatch.setattr("httpx.AsyncClient", _Client)
    monkeypatch.setenv(trade_blocks.ENV, "store")
    try:
        assert await trade_blocks.check_engine_schema("http://engine:8080") is None
        assert trade_blocks.mode() == "store"
        # Kept for max_age_s: no second read.
        assert await trade_blocks.check_engine_schema("http://engine:8080", max_age_s=60) is None
        assert len(bodies) == 1
        reason = await trade_blocks.check_engine_schema("http://engine:8080")
        assert str(reason).startswith("engine_schema_unknown")
        assert trade_blocks.mode() == "off"
        reason = await trade_blocks.check_engine_schema(None)
        assert "ENGINE_HTTP_URL" in str(reason)
    finally:
        trade_blocks.reset_engine_schema()


def test_block_key_moves_with_every_part() -> None:
    from datetime import UTC, datetime, timedelta  # noqa: PLC0415

    at = datetime(2026, 11, 22, 12, 0, tzinfo=UTC)
    key = trade_blocks.block_key("ctx", "p1", at, at)
    assert trade_blocks.block_key("ctx", "p1", at, at) == key
    assert trade_blocks.block_key("ctx2", "p1", at, at) != key
    assert trade_blocks.block_key("ctx", "p2", at, at) != key
    assert trade_blocks.block_key("ctx", "p1", at + timedelta(microseconds=1), at) != key
    assert trade_blocks.block_key("ctx", "p1", at, at + timedelta(microseconds=1)) != key


def test_routing_keeps_what_the_runner_reads_without_the_body() -> None:
    body = {
        "swap_type": "Payer",
        "effective_date": "2025-01-01",
        "termination_date": "2030-01-01",
        "notional": 1e6,
        "floating_leg": {"fixing_days": 2, "schedule": {"frequency": "Quarterly", "x": 1}},
    }
    routing = trade_blocks.routing_body("swaps_ir", body)
    assert routing["swap_type"] == "Payer"  # the P&L cash pass's sign
    assert "notional" not in routing
    assert routing["floating_leg"] == {"fixing_days": 2, "schedule": {"frequency": "Quarterly"}}


def test_find_values_on_an_inline_point() -> None:
    def market(v: float) -> ResolvedMarketData:
        curve = _resolved_curve(_CURVE_ID, points=[_deposit_point(quote_id=None, rate=v)])
        return _resolved(curves=[curve])

    tpl = _tpl(market(0.0425))
    probe = build_swap_ir_request_object([], resolved=market(7777.0)).pricing
    paths = fb_blocks.find_values(tpl, probe, {"q": 7777.0})
    assert paths == {"q": f"rates.curves[{_CURVE_ID}].points[0].point.rate"}
    for v in (0.0426, 0.0, -0.5):
        rebuilt = _tpl(market(v)).market
        assert rebuilt is not None
        assert fb_blocks.patch_market(tpl, {paths["q"]: v}).data == rebuilt.data
    # A sentinel that is nowhere: not patchable.
    assert fb_blocks.find_values(tpl, probe, {"q": 1.0}) is None


def test_price_only_npvs_reads_the_npvs_vector() -> None:
    from quantra_common.engine_client._generated.quantra.PriceVanillaSwapResponse import (  # noqa: PLC0415
        PriceVanillaSwapResponseT,
    )

    resp = PriceVanillaSwapResponseT()
    resp.swaps = []
    resp.npvs = [1.5, -2.25, 0.0]
    data = pack_request(resp)
    assert fb_blocks.price_only_npvs("PriceVanillaSwap", data, 3) == [1.5, -2.25, 0.0]
    with pytest.raises(ValueError, match="3 NPVs for 2 trades"):
        fb_blocks.price_only_npvs("PriceVanillaSwap", data, 2)


def test_swap_context_reads_ids_and_conventions() -> None:
    market = _market()
    ctx = trade_blocks.context("swaps_ir", market, {})
    assert str(market.curves[0].id) in ctx
    other = dataclasses.replace(market, quotes=(_quote(value=0.5),))
    assert trade_blocks.context("swaps_ir", other, {}) == ctx  # quotes are not in it


# --------------------------------------------------------------------------- executor path


def _block_trade(name: str) -> Any:
    """A real trade table carrying ``name`` (in its fixed leg's currency string)."""

    from quantra_common.engine_client._generated.quantra.PriceVanillaSwap import (  # noqa: PLC0415
        PriceVanillaSwapT,
    )
    from quantra_common.engine_client._generated.quantra.SwapLeg import SwapLegT  # noqa: PLC0415
    from quantra_common.engine_client._generated.quantra.VanillaSwap import (  # noqa: PLC0415
        VanillaSwapT,
    )

    leg = SwapLegT()
    leg.currency = name
    swap = VanillaSwapT()
    swap.fixedLeg = leg
    trade = PriceVanillaSwapT()
    trade.vanillaSwap = swap
    return trade


class _BlockEngine:
    """Refuses a request holding a ``bad`` trade; answers the names it read."""

    def __init__(self) -> None:
        self.sizes: list[int] = []

    async def call(self, rpc: Any, data: bytes) -> bytes:
        del rpc
        names = re.findall(rb"(ok\d+|bad-[ab])", data)
        self.sizes.append(len(names))
        if any(n.startswith(b"bad") for n in names):
            raise _coded(422, "engine_invalid_request")
        return b"\n".join(names)


def _block_codec() -> Any:
    def build(trades: Sequence[Any], market: Any, shared: Any) -> tuple[Any, Any]:
        del market, shared
        root = PriceVanillaSwapRequestT()
        root.swaps = [_block_trade(t.name) for t in trades]
        return "PriceVanillaSwap", root

    def decode(data: bytes, trades: Sequence[Any], *_a: Any) -> list[Any]:
        names = data.split(b"\n")
        assert len(names) == len(trades)
        return [_Result(npv=float(len(n))) for n in names]

    return engine_batch.Codec(build, decode)


async def test_block_batch_splits_and_refuses_like_the_own_path(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv(trade_blocks.ENV, "store")
    monkeypatch.setitem(engine_batch.CODECS, "swaps_ir", _block_codec())
    monkeypatch.setattr(trade_blocks, "context", lambda *_a: "ctx")
    fake = _FakeProduct()
    engine = _BlockEngine()
    ex = _executor()
    ex.deps.costs = CostModel()
    ex.engine = CountingEngineClient(cast("Any", engine))
    market = PreparedMarket(cast("ResolvedMarketData", object()), {})
    names = [f"ok{i}" for i in range(14)]
    names[3] = "bad-a"
    names[11] = "bad-b"
    batch = [(e, market) for e in _entries(names)]
    stats = ProductStats(path="batch")
    await ex._price_block_batch(fake.product(), batch, stats)

    st = ex.state
    assert st is not None
    by_pos = {r["position_id"]: r for r in st.pending_results}
    assert len(by_pos) == 14
    assert by_pos["pos-3"]["status"] == "refused"
    assert by_pos["pos-3"]["error"]["code"] == "engine_invalid_request"
    assert by_pos["pos-3"]["batch_size"] == 1
    assert by_pos["pos-11"]["status"] == "refused"
    assert by_pos["pos-0"]["npv"] == 3.0  # "ok0"
    assert sum(r["status"] == "priced" for r in st.pending_results) == 12
    assert engine.sizes[0] == 14  # one assembled request first
    assert stats.splits > 0
    assert stats.blocks_built == 14  # each trade translated + packed once
    assert stats.blocks_fallback == 2  # only the two bad trades went to the own path
    assert fake.calls == [1, 1]


def test_template_of_a_root_converted_from_engine_json() -> None:
    """A root built by fb_json (the commodity route's) carries an instance ``Pack``:
    the template keeps only the request's own fields (else assembly refused it and
    every commodity batch fell back to the own path)."""

    from quantra_common.engine_client._generated.quantra.Pricing import PricingT  # noqa: PLC0415
    from quantra_common.engine_client.fb_json import from_json  # noqa: PLC0415

    pricing = PricingT()
    pricing.asOfDate = "2026-11-13"
    root = from_json(
        "PriceVanillaSwapRequest", {"include_flows": True}, objects={"pricing": pricing}
    )
    assert "Pack" in vars(root)
    tpl = fb_blocks.template("PriceVanillaSwap", root, "swaps")
    assert set(tpl.fields) <= {"includeFlows"}
    data = fb_blocks.assemble(tpl, [], price_only=True)
    request = PriceVanillaSwapRequest.GetRootAs(data, 0)
    assert request.IncludeFlows() is True
    assert request.PriceOnly() is True
