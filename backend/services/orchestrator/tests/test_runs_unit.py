"""Valuation runs: planner grouping, batch split on refusal, FX conversion, helpers.

No database, no engine: the executor's batch path is driven with a fake
product whose engine call refuses any batch holding a "bad" trade.
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from datetime import date
from types import SimpleNamespace
from typing import Any, cast

import pytest
from fastapi import HTTPException
from pydantic import BaseModel

from quantra_common.engine_client import EngineTimeoutError
from quantra_orchestrator.portfolio.context import MarketPin
from quantra_orchestrator.pricing._translator import ResolvedMarketData
from quantra_orchestrator.runs import store
from quantra_orchestrator.runs.executor import (
    Entry,
    Position,
    ProductStats,
    RunDeps,
    TaskExecutor,
    _RunState,
    classify,
    convert,
    fx_table,
)
from quantra_orchestrator.runs.products import (
    BATCH_PRODUCTS,
    BatchProduct,
    PreparedMarket,
    market_key,
    split_result,
)
from quantra_orchestrator.runs.schemas import RunConfig

AS_OF = date(2025, 1, 15)


# --------------------------------------------------------------------------- planner


def test_market_key_groups_by_pricing_block_and_top_level_market_keys() -> None:
    a = {"pricing": {"curve_set_id": "cs1", "index_id": "i1"}, "notional": 1e6, "fixed_rate": 0.02}
    b = {"pricing": {"index_id": "i1", "curve_set_id": "cs1"}, "notional": 5e6, "fixed_rate": 0.03}
    c = {"pricing": {"curve_set_id": "cs1", "index_id": "i2"}, "notional": 1e6}
    d = {**a, "use_same_curve": True}
    assert market_key("swaps_ir", a) == market_key(
        "swaps_ir", b
    )  # economics ignored, key order too
    assert market_key("swaps_ir", a) != market_key("swaps_ir", c)  # another index
    assert market_key("swaps_ir", a) != market_key("bonds_fixed", a)  # another product
    assert market_key("bonds_floating", a) != market_key("bonds_floating", d)


def test_every_product_kind_has_a_batch_path() -> None:
    assert set(BATCH_PRODUCTS) == {
        "swaps_ir",
        "bonds_fixed",
        "bonds_floating",
        "cds",
        "swaptions",
        "equity_options",
        "swaps_inflation",
        "fx_forwards",
        "commodity_swaps",
    }


def test_market_key_of_the_former_per_trade_products() -> None:
    zc = {"pricing": {"curves": [{"id": "n"}]}, "swaps": [{"zero_coupon_inflation_swap": {}}]}
    yy = {"pricing": {"curves": [{"id": "n"}]}, "swaps": [{"year_on_year_inflation_swap": {}}]}
    assert market_key("swaps_inflation", zc) != market_key("swaps_inflation", yy)
    eq_a = {"pricing": {"vol_surface_id": "v"}, "spot": 100.0, "strike": 90}
    eq_b = {"pricing": {"vol_surface_id": "v"}, "spot": 101.0, "strike": 90}
    assert market_key("equity_options", eq_a) != market_key("equity_options", eq_b)
    leg = {"discount_curve_id": "d", "price": {"commodity_curve_id": "c1", "spread": 1.0}}
    other = {"discount_curve_id": "d", "price": {"commodity_curve_id": "c1", "spread": 2.0}}
    third = {"discount_curve_id": "d", "price": {"commodity_curve_id": "c2"}}
    fixed = {"discount_curve_id": "d", "price": {"price": 80.0}}
    a = {"leg1": leg, "leg2": fixed}
    b = {"leg1": other, "leg2": {**fixed, "price": {"price": 81.0}}}
    c = {"leg1": third, "leg2": fixed}
    # Same curves and spot prices = same market, whatever the economics.
    assert market_key("commodity_swaps", a) == market_key("commodity_swaps", b)
    assert market_key("commodity_swaps", a) != market_key("commodity_swaps", c)


def test_split_result_keeps_measures_and_flows_only_when_asked() -> None:
    result = {
        "npv": 12.5,
        "fair_rate": 0.031,
        "extras": {"fair_spread": 0.0},
        "fixed_leg_flows": [{"amount": 1.0}],
        "greeks": None,
    }
    npv, measures, flows = split_result(result, include_flows=False)
    assert npv == 12.5
    assert measures == {"fair_rate": 0.031, "extras": {"fair_spread": 0.0}}
    assert flows is None
    _npv, _m, flows = split_result(result, include_flows=True)
    assert flows == {"fixed_leg_flows": [{"amount": 1.0}]}


# --------------------------------------------------------------------------- fx


def _pin(quotes: dict[tuple[str, date], tuple[float, str | None]] | None = None) -> MarketPin:
    return MarketPin(snapshot_id="s1", name="EOD", as_of=AS_OF, item_count=0, quotes=quotes or {})


def test_fx_table_reads_rates_and_linked_quotes_both_ways() -> None:
    pin = _pin({("EUR.FX.ECB.EURGBP.1D.SPOT", AS_OF): (0.85, "ecb")})
    table = fx_table(
        pin,
        [
            {"base_currency": "EUR", "quote_currency": "USD", "rate": 1.085, "quote_id": None},
            {
                "base_currency": "EUR",
                "quote_currency": "GBP",
                "rate": None,
                "quote_id": "EUR.FX.ECB.EURGBP.1D.SPOT",
            },
            {"base_currency": "EUR", "quote_currency": "JPY", "rate": None, "quote_id": "MISSING"},
        ],
    )
    assert table[("EUR", "USD")] == 1.085
    assert table[("USD", "EUR")] == pytest.approx(1 / 1.085)
    assert table[("EUR", "GBP")] == 0.85
    assert ("EUR", "JPY") not in table


def test_convert_same_currency_pair_and_missing() -> None:
    fx = {("USD", "EUR"): 0.9}
    assert convert(100.0, "EUR", "EUR", fx) == (100.0, 1.0, False)
    value, rate, missing = convert(100.0, "USD", "EUR", fx)
    assert value == pytest.approx(90.0)
    assert rate == 0.9
    assert not missing
    assert convert(100.0, "JPY", "EUR", fx) == (None, None, True)
    assert convert(None, "USD", "EUR", fx) == (None, None, False)


# --------------------------------------------------------------------------- errors


def _coded(status_code: int, code: str, field: str | None = None) -> HTTPException:
    exc = HTTPException(status_code=status_code, detail=f"{code} happened")
    exc.code = code  # type: ignore[attr-defined]
    exc.details = [{"field": field}] if field else None  # type: ignore[attr-defined]
    return exc


def test_classify_refusal_failure_and_no_split_codes() -> None:
    status, error, split = classify(_coded(422, "engine_invalid_request", "notional"))
    assert (status, error["code"], error["field"], split) == (
        "refused",
        "engine_invalid_request",
        "notional",
        True,
    )
    status, error, split = classify(EngineTimeoutError("slow"))
    # A request past the engine deadline is timed_out (its own status), never split.
    assert (status, error["code"], split) == ("timed_out", "engine_timeout", False)
    status, error, split = classify(RuntimeError("boom"))
    assert status == "failed"
    assert split
    assert error["details"][-1]["exception"] == "RuntimeError"


def test_result_order_whitelist() -> None:
    assert store.result_order(None) == "rr.seq ASC"
    assert store.result_order("-npv").startswith("rr.npv DESC NULLS LAST")
    with pytest.raises(ValueError, match="unknown sort key"):
        store.result_order("npv; drop table")


# --------------------------------------------------------------------------- batch split


@dataclass
class _Result:
    npv: float

    def model_dump(self, mode: str = "python") -> dict[str, Any]:
        del mode
        return {"npv": self.npv, "fair_rate": 0.02}


class _Req(BaseModel):
    trade_id: str


@dataclass
class _Trade:
    name: str


class _FakeProduct:
    """A bundle callable that refuses any batch holding a trade named ``bad*``."""

    def __init__(self) -> None:
        self.calls: list[int] = []

    async def price(
        self, engine: Any, items: Sequence[Any], shared: dict[str, Any]
    ) -> list[_Result]:
        del engine, shared
        self.calls.append(len(items))
        if any(i.trade.name.startswith("bad") for i in items):
            raise _coded(422, "engine_invalid_request")
        return [_Result(npv=float(len(i.trade.name))) for i in items]

    def product(self) -> BatchProduct:
        async def prepare(*_a: Any, **_k: Any) -> PreparedMarket:
            raise AssertionError("not used")

        return BatchProduct(
            "swaps_ir",
            prepare,
            lambda i, n, r: _Trade(name=n or i),
            self.price,
            lambda pid, as_of, snap, flows: _Req(trade_id=pid),
        )


def _executor(config: RunConfig | None = None) -> TaskExecutor:
    deps = cast("RunDeps", SimpleNamespace(engine=None, ro=None, rw=None))
    ex = TaskExecutor(deps, {"id": "run-1"})
    ex.state = _RunState(
        run_id="run-1",
        owner="u1",
        as_of=AS_OF,
        snapshot_id="00000000-0000-0000-0000-000000000001",
        config=config or RunConfig(),
        book_currency="EUR",
        pin=_pin(),
        fx={("USD", "EUR"): 0.5},
        progress={"total": 0, "done": 0, "priced": 0, "refused": 0, "failed": 0},
    )
    return ex


def _entries(names: list[str], currency: str = "EUR") -> list[Entry]:
    return [
        Entry(
            position=Position(
                id=f"pos-{i}",
                seq=i,
                book_id="b1",
                product_kind="swaps_ir",
                trade_id=f"t-{i}",
                quantity=2.0,
            ),
            priced_id=f"p-{i}",
            name=name,
            currency=currency,
            request={},
        )
        for i, name in enumerate(names)
    ]


async def test_refused_batch_is_split_down_to_the_bad_trades() -> None:
    fake = _FakeProduct()
    ex = _executor()
    market = PreparedMarket(cast("ResolvedMarketData", object()), {})
    names = [f"ok{i}" for i in range(14)]
    names[3] = "bad-a"
    names[11] = "bad-b"
    batch = [(e, market) for e in _entries(names)]
    stats = ProductStats(path="batch")
    await ex._price_batch(fake.product(), batch, stats)

    st = ex.state
    assert st is not None
    by_pos = {r["position_id"]: r for r in st.pending_results}
    assert len(by_pos) == 14
    assert by_pos["pos-3"]["status"] == "refused"
    assert by_pos["pos-11"]["status"] == "refused"
    assert by_pos["pos-3"]["error"]["code"] == "engine_invalid_request"
    assert by_pos["pos-3"]["batch_size"] == 1  # isolated alone
    priced = [r for r in st.pending_results if r["status"] == "priced"]
    assert len(priced) == 12
    assert by_pos["pos-0"]["npv"] == 3.0
    assert by_pos["pos-0"]["position_npv"] == 6.0  # x quantity 2
    assert by_pos["pos-0"]["npv_reporting"] == 6.0  # EUR book, EUR trade
    assert stats.splits > 0
    assert fake.calls[0] == 14
    # One history row per trade, priced or refused, linked from the result.
    assert len(st.pending_history) == 14
    history_ids = {h["id"] for h in st.pending_history}
    assert {r["pricing_history_id"] for r in st.pending_results} == history_ids
    refused_hist = next(h for h in st.pending_history if h["product_id"] == "p-3")
    assert refused_hist["response"]["error"]["code"] == "engine_invalid_request"
    assert refused_hist["run_id"] == "run-1"
    assert st.progress == {"total": 0, "done": 14, "priced": 12, "refused": 2, "failed": 0}


async def test_unsplittable_failure_fails_the_whole_batch_once() -> None:
    ex = _executor()

    async def timeout(*_a: Any, **_k: Any) -> list[_Result]:
        raise EngineTimeoutError("slow")

    fake = _FakeProduct()
    product = fake.product()
    product = BatchProduct(
        product.kind, product.prepare, product.make_trade, timeout, product.request_model
    )
    market = PreparedMarket(cast("ResolvedMarketData", object()), {})
    stats = ProductStats(path="batch")
    await ex._price_batch(product, [(e, market) for e in _entries(["a", "b", "c"])], stats)
    st = ex.state
    assert st is not None
    assert [r["status"] for r in st.pending_results] == ["timed_out"] * 3
    assert {r["error"]["code"] for r in st.pending_results} == {"engine_timeout"}
    assert stats.splits == 0


async def test_fx_conversion_and_missing_flag_on_results() -> None:
    fake = _FakeProduct()
    ex = _executor()
    market = PreparedMarket(cast("ResolvedMarketData", object()), {})
    usd = _entries(["usd1"], currency="USD")
    jpy = _entries(["jpy1"], currency="JPY")
    jpy[0].position.id = "pos-jpy"
    await ex._price_batch(
        fake.product(), [(usd[0], market), (jpy[0], market)], ProductStats("batch")
    )
    st = ex.state
    assert st is not None
    usd_row, jpy_row = st.pending_results
    assert usd_row["position_npv"] == 8.0
    assert usd_row["npv_reporting"] == 4.0
    assert usd_row["fx_rate"] == 0.5
    assert usd_row["fx_missing"] is False
    assert jpy_row["npv_reporting"] is None
    assert jpy_row["fx_missing"] is True


async def test_market_failure_on_two_trades_refuses_the_group_without_per_trade_assembly() -> None:
    ex = _executor()
    calls: list[str] = []

    async def prepare(pid: str, **_k: Any) -> PreparedMarket:
        calls.append(pid)
        raise _coded(422, "snapshot_missing_item")

    fake = _FakeProduct().product()
    product = BatchProduct(fake.kind, prepare, fake.make_trade, fake.price, fake.request_model)
    group = _entries([f"t{i}" for i in range(50)])
    out = await ex._markets(product, group)
    assert len(calls) == 2  # first trade, then a second one to tell market from trade
    assert all(m is None for _e, m, _x in out)


async def test_trade_level_assembly_failure_is_isolated() -> None:
    ex = _executor()
    market = PreparedMarket(cast("ResolvedMarketData", object()), {})

    async def prepare(pid: str, **_k: Any) -> PreparedMarket:
        if pid == "p-0":
            raise _coded(422, "swap_ir_curve_resolution_failed")
        return market

    fake = _FakeProduct().product()
    product = BatchProduct(fake.kind, prepare, fake.make_trade, fake.price, fake.request_model)
    out = await ex._markets(product, _entries(["a", "b", "c"]))
    assert [m is None for _e, m, _x in out] == [True, False, False]
