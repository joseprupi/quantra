"""Sensitivity runs: planned scenarios, bumped markets, patched market blocks."""

from __future__ import annotations

import uuid

import pytest

from quantra_orchestrator.pricing.swap_ir.engine_io import build_swap_ir_request_object
from quantra_orchestrator.runs import fb_blocks
from quantra_orchestrator.runs import sensitivity as sens

from .test_swap_ir_engine_io import _deposit_point, _quote, _resolved, _resolved_curve

_C1 = uuid.UUID("7a4b0c61-0d3e-4f55-9a1e-2b7f3c9d8e01")


def _points() -> list[dict[str, object]]:
    return [
        {
            "point_type": "DepositHelper",
            "point": {"rate": 0.03, "tenor_number": 1, "tenor_time_unit": "Months"},
        },
        {
            "point_type": "SwapHelper",
            "point": {"quote_id": "EUR.IRS.5Y", "tenor_number": 5, "tenor_time_unit": "Years"},
        },
        {
            "point_type": "DiscountFactorPoint",
            "point": {"date": "2030-01-01", "discount_factor": 0.9},
        },
        {"point_type": "FutureHelper", "point": {"price": 97.5}},
        {"point_type": "ZeroRatePoint", "point": {"date": "2031-01-01", "zero_rate": 0.02}},
    ]


def test_per_quote_plans_one_scenario_per_point_and_lists_refusals() -> None:
    curves = [{"id": "c1", "name": "EUR", "currency": "EUR", "points": _points()}]
    plan = sens.plan_scenarios(curves, "per_quote")
    assert [s["scenario"] for s in plan] == [0, 1, 2, 3, 4]
    assert [s.get("method") for s in plan] == [None, None, "refused", "refused", None]
    assert plan[0]["pillar"] == "1M"
    assert plan[0]["quote_label"] == "Deposit 1M"
    assert plan[1]["quote_label"] == "EUR.IRS.5Y"  # linked: the market-data id
    assert plan[2]["code"] == sens.REFUSED_NOT_A_RATE
    assert plan[3]["code"] == sens.REFUSED_NOT_A_RATE
    assert plan[4]["pillar"] == "2031-01-01"
    assert sens.bumps_of(plan[1]) == [sens.QuoteRef(1, "rate", "EUR.IRS.5Y")]
    assert sens.bumps_of(plan[4]) == [sens.QuoteRef(4, "zero_rate", None)]
    assert sens.bumps_of(plan[2]) == []


def test_parallel_plans_one_scenario_per_curve() -> None:
    curves = [
        {"id": "c1", "name": "A", "currency": "EUR", "points": _points()},
        {"id": "c2", "name": "B", "currency": "USD", "points": [_points()[2]]},
    ]
    plan = sens.plan_scenarios(curves, "parallel")
    assert len(plan) == 2
    assert [r.index for r in sens.bumps_of(plan[0])] == [0, 1, 4]
    assert len(plan[0]["not_bumped"]) == 2
    assert plan[1]["method"] == "refused"  # only a discount factor


def test_bumped_market_moves_one_curve_point_only() -> None:
    curve = _resolved_curve(_C1, points=[_deposit_point(quote_id=None, rate=0.04)])
    other = _resolved_curve(uuid.uuid4(), points=[_deposit_point(quote_id="USD.IRS.1Y")])
    market = _resolved(curves=[curve, other], quotes=[_quote(value=0.0425)])
    refs = [sens.QuoteRef(0, "rate")]
    assert sens.base_values(market, str(_C1), refs) == [0.04]
    bumped = sens.bumped_market(market, str(_C1), {0: ("rate", 0.04 + 1e-4)})
    assert bumped.curves[0].points[0]["point"]["rate"] == 0.04 + 1e-4
    assert market.curves[0].points[0]["point"]["rate"] == 0.04  # the input is untouched
    assert bumped.curves[1] is market.curves[1]
    assert sens.market_curve_ids(market) == {str(_C1), str(other.id)}


def test_bumped_linked_point_gets_the_number_inline() -> None:
    curve = _resolved_curve(_C1, points=[_deposit_point(quote_id="USD.IRS.1Y")])
    market = _resolved(curves=[curve], quotes=[_quote(value=0.0425)])
    refs = [sens.QuoteRef(0, "rate", "USD.IRS.1Y")]
    assert sens.base_values(market, str(_C1), refs) == [0.0425]
    bumped = sens.bumped_market(market, str(_C1), {0: ("rate", 0.0426)})
    inner = bumped.curves[0].points[0]["point"]
    assert "quote_id" not in inner
    assert inner["rate"] == 0.0426


@pytest.mark.parametrize("value", [0.0426, 0.0, -0.01])
def test_patched_market_block_equals_the_rebuilt_one(value: float) -> None:
    curve = _resolved_curve(_C1, points=[_deposit_point(quote_id=None, rate=0.04)])
    market = _resolved(curves=[curve])

    def tpl(v: float) -> fb_blocks.Template:
        m = sens.bumped_market(market, str(_C1), {0: ("rate", v)})
        root = build_swap_ir_request_object([], resolved=m)
        return fb_blocks.template("PriceVanillaSwap", root, "swaps")

    base_root = build_swap_ir_request_object([], resolved=market)
    base = fb_blocks.template("PriceVanillaSwap", base_root, "swaps")
    probe = build_swap_ir_request_object(
        [], resolved=sens.bumped_market(market, str(_C1), {0: ("rate", 7777.0)})
    ).pricing
    paths = fb_blocks.find_values(base, probe, {"k": 7777.0})
    assert paths is not None
    want = tpl(value).market
    assert want is not None
    assert fb_blocks.patch_market(base, {paths["k"]: value}).data == want.data


# --------------------------------------------------------------------------- re-queued task


class _Rows:
    def __init__(self, rows: list[dict[str, object]]) -> None:
        self._rows = rows

    def mappings(self) -> _Rows:
        return self

    def all(self) -> list[dict[str, object]]:
        return self._rows


class _Conn:
    def __init__(self, rows: list[dict[str, object]]) -> None:
        self._rows = rows

    async def __aenter__(self) -> _Conn:
        return self

    async def __aexit__(self, *_a: object) -> None:
        return None

    async def execute(self, *_a: object) -> _Rows:
        return _Rows(self._rows)


class _Ro:
    def __init__(self, rows: list[dict[str, object]]) -> None:
        self._rows = rows

    def connect(self) -> _Conn:
        return _Conn(self._rows)


async def test_requeued_task_after_a_runner_died_mid_scenario_redoes_the_deltas(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The runner died after the base results of pos-0 and pos-1 were flushed and
    after pos-0's deltas were written, before pos-1's. The re-queued task must
    price pos-1 again for its scenarios (keeping its stored base result) and
    leave pos-0 alone; pos-2 is priced as usual."""

    from typing import Any, cast  # noqa: PLC0415

    from quantra_orchestrator.runs import store  # noqa: PLC0415
    from quantra_orchestrator.runs.executor import Outcome  # noqa: PLC0415

    from .test_runs_unit import _entries, _executor  # noqa: PLC0415

    ex = _executor()
    ex.run_kind = "sensitivity"
    ex.task = {
        "id": "run-1",
        "position_ids": ["pos-0", "pos-1", "pos-2"],
        "seqs": [0, 1, 2],
    }
    rows = [
        {
            "id": f"pos-{i}",
            "book_id": "b1",
            "product_kind": "swaps_ir",
            "trade_id": f"t-{i}",
            "quantity": 2.0,
        }
        for i in range(3)
    ]
    ex.deps.ro = cast("Any", _Ro(rows))

    async def done(*_a: object) -> set[str]:
        return {"pos-0", "pos-1"}  # both base results were flushed

    async def redo(*_a: object) -> dict[str, tuple[float, str | None]]:
        return {"pos-1": (7.0, "EUR")}  # pos-1: base stored, deltas not

    monkeypatch.setattr(store, "done_position_ids", done)
    monkeypatch.setattr(store, "sensitivity_redo_ids", redo)
    positions = await ex._positions()
    assert [p.id for p in positions] == ["pos-1", "pos-2"]

    entries = _entries(["a", "b", "c"])
    # The base valuation prices pos-1 again: its stored result is kept (no
    # second row), the scenarios read the stored NPV.
    ex._add(entries[1], Outcome("priced", result={"npv": 7.0, "currency": "EUR"}))
    ex._add(entries[2], Outcome("priced", result={"npv": 3.0, "currency": "EUR"}))
    st = ex.state
    assert st is not None
    assert [r["position_id"] for r in st.pending_results] == ["pos-2"]
    assert ex.base_npv == {"pos-1": 7.0, "pos-2": 3.0}
    ex._sens_record(0, entries[1], 7.5, None)
    ex._sens_record(0, entries[2], 2.0, None)
    assert ex.sens_acc["pos-1"]["deltas"] == [1.0]  # (7.5 - 7.0) x 2
    assert ex.sens_acc["pos-2"]["deltas"] == [-2.0]
    assert "pos-0" not in ex.sens_acc
