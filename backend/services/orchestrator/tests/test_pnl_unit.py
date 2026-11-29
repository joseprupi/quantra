"""P&L report arithmetic, snapshot diff and the rolled market (no database, no engine)."""

from __future__ import annotations

from datetime import date
from typing import Any

import pytest

from quantra_orchestrator.pnl.cash import cash_in_window
from quantra_orchestrator.pnl.compute import (
    Factor,
    build_lines,
    common_positions,
    summarize,
)
from quantra_orchestrator.pnl.diff import (
    SnapshotContent,
    diff_snapshots,
    factor_changes,
    factor_pin,
    roll_overrides,
)
from quantra_orchestrator.pnl.schemas import PnlReportCreate
from quantra_orchestrator.portfolio.context import MarketPin
from quantra_orchestrator.portfolio.pinning import rewrite_pinned
from quantra_orchestrator.portfolio.snapshots import PinnedItem
from quantra_orchestrator.runs.pins import derive_pin, is_derived, roll_quotes
from quantra_orchestrator.runs.schedule import may_pay_between, schedule_dates

A_DAY = date(2026, 11, 19)
B_DAY = date(2026, 11, 20)
SID = "6f1c2b0e-9a1d-4c55-8a51-0b9cf2a0b111"
CID = "0c9ad8e5-3e2b-4f61-9b7c-5b1d3f0e2222"


def _row(
    seq: int,
    trade: str,
    npv: float | None,
    *,
    qty: float = 1.0,
    ccy: str = "EUR",
    kind: str = "swaps_ir",
    status: str = "priced",
    version: int = 1,
    priced: str | None = None,
    position: str | None = None,
    book: str = "b-1",
    error: dict[str, Any] | None = None,
) -> dict[str, Any]:
    return {
        "position_id": position or f"p-{trade}",
        "seq": seq,
        "book_id": book,
        "book_name": "Book " + book,
        "product_kind": kind,
        "trade_id": trade,
        "priced_trade_id": priced or trade,
        "trade_name": f"T {trade}",
        "quantity": qty,
        "status": status,
        "npv": npv,
        "currency": ccy,
        "error": error,
        "pricing_history_id": None,
        "trade_version": version,
    }


def _world() -> dict[str, Any]:
    """A: c1 c2 c3 r1 r2(refused) am1 ; B: c1 c2 c3(refused) n1 n2(refused) am1(v2)."""

    a = [
        _row(0, "c1", 100.0, qty=2),
        _row(1, "c2", -50.0),
        _row(2, "c3", 10.0),
        _row(3, "r1", 40.0),
        _row(4, "r2", None, status="refused", error={"code": "x", "message": "no"}),
        _row(5, "am1", 5.0),
        _row(6, "u1", 7.0, ccy="USD"),
    ]
    b = [
        _row(0, "c1", 103.0, qty=2),
        _row(1, "c2", -49.0),
        _row(2, "c3", None, status="failed", error={"code": "engine_timeout", "message": "t"}),
        _row(3, "n1", 30.0),
        _row(4, "n2", None, status="refused", error={"code": "y", "message": "nope"}),
        _row(5, "am1", 6.0, version=2),
        _row(6, "u1", 8.0, ccy="USD"),
    ]
    roll = {
        "p-c1": _row(0, "c1", 101.0, qty=2),
        # c2 not priced in the roll: residual
        "p-c2": _row(
            1,
            "c2",
            None,
            status="refused",
            error={"code": "missing_required_fixing", "message": "fix"},
        ),
        "p-u1": _row(6, "u1", 7.5, ccy="USD"),
    }
    return {"a": a, "b": b, "roll": roll}


def test_common_positions_are_unchanged_trades_priced_in_both() -> None:
    w = _world()
    assert common_positions(w["a"], w["b"]) == ["p-c1", "p-c2", "p-u1"]


def test_lines_categories_and_explain() -> None:
    w = _world()
    fx = {("USD", "EUR"): 0.9, ("EUR", "USD"): 1 / 0.9}
    lines = build_lines(w["a"], w["b"], w["roll"], fx=fx, reporting_currency="EUR")
    by = {x["trade_id"]: x for x in lines}
    assert [x["trade_id"] for x in lines] == ["c1", "c2", "c3", "n1", "n2", "am1", "u1", "r1", "r2"]

    c1 = by["c1"]
    assert (c1["category"], c1["status"]) == ("common", "ok")
    assert c1["npv_a"] == 200.0
    assert c1["npv_b"] == 206.0
    assert c1["npv_roll"] == 202.0
    assert c1["carry"] == 2.0
    assert c1["market"] == 4.0
    assert c1["residual"] == 0.0
    assert c1["pnl"] == 6.0
    assert c1["driver"] == "market"

    c2 = by["c2"]
    assert (c2["category"], c2["status"]) == ("common", "residual")
    assert c2["residual"] == 1.0
    assert c2["carry"] is None
    assert c2["error"]["code"] == "missing_required_fixing"
    assert c2["error"]["side"] == "roll"

    c3 = by["c3"]
    assert (c3["category"], c3["status"]) == ("common", "excluded")
    assert c3["pnl"] is None
    assert c3["error"] == {"code": "engine_timeout", "message": "t", "side": "B"}

    assert (by["n1"]["category"], by["n1"]["pnl"]) == ("new", 30.0)
    assert by["n2"]["status"] == "excluded"
    assert (by["r1"]["category"], by["r1"]["pnl"]) == ("removed", -40.0)
    assert by["r2"]["status"] == "excluded"
    am1 = by["am1"]
    assert (am1["category"], am1["status"], am1["pnl"]) == ("amended", "ok", 1.0)
    assert am1["error"]["changed"] == ["trade_version"]

    u1 = by["u1"]
    assert u1["fx_rate"] == 0.9
    assert u1["pnl_reporting"] == pytest.approx(0.9)
    assert u1["carry_reporting"] == pytest.approx(0.45)


def test_summary_adds_up_in_every_currency_and_reporting() -> None:
    w = _world()
    fx = {("USD", "EUR"): 0.9}
    lines = build_lines(w["a"], w["b"], w["roll"], fx=fx, reporting_currency="EUR")
    s = summarize(lines, reporting_currency="EUR")
    assert s["counts"] == {
        "lines": 9,
        "common": 4,
        "new": 2,
        "removed": 2,
        "amended": 1,
        "ok": 5,
        "residual": 1,
        "excluded": 3,
        "fx_missing": 0,
        "cash_not_available": 3,  # c1, c2, u1: no cash pass in this world
    }
    eur = s["totals"]["by_currency"]["EUR"]
    # NPV A = 200 - 50 + 10 + 40 + 5 ; NPV B = 206 - 49 + 30 + 6
    assert eur["npv_a"] == 205.0
    assert eur["npv_b"] == 193.0
    assert eur["carry"] == 2.0
    assert eur["market"] == 4.0
    assert eur["residual"] == 1.0
    assert eur["new"] == 30.0
    assert eur["removed"] == -40.0
    assert eur["amended"] == 1.0
    assert eur["unpriced"] == -10.0  # c3 priced only in A
    legs = sum(eur[k] for k in ("carry", "market", "new", "removed", "amended", "residual"))
    assert legs == eur["pnl"]
    assert eur["npv_b"] - eur["npv_a"] == pytest.approx(eur["pnl"] + eur["unpriced"])

    ex = s["explain"]
    assert ex["currency"] == "EUR"
    assert ex["carry"] == pytest.approx(2.0 + 0.45)
    assert ex["market"] == pytest.approx(4.0 + 0.45)
    walk = s["waterfall"]
    assert walk[0]["step"] == "npv_a"
    assert walk[-1]["step"] == "npv_b"
    assert sum(w_["value"] for w_ in walk[1:-1]) == pytest.approx(
        walk[-1]["value"] - walk[0]["value"]
    )
    assert s["fx_missing"] is False
    assert s["top_movers"][0]["trade_id"] == "r1"
    assert [r["trade_id"] for r in s["top_refused"]][:2] == ["c2", "c3"]
    products = {b["key"]: b for b in s["breakdowns"]["by_product"]}
    assert products["swaps_ir"]["count"] == 9


def test_fx_missing_gives_per_currency_totals_only() -> None:
    w = _world()
    lines = build_lines(w["a"], w["b"], w["roll"], fx={}, reporting_currency="EUR")
    s = summarize(lines, reporting_currency="EUR")
    assert s["fx_missing"] is True
    assert s["fx_missing_currencies"] == ["USD"]
    assert s["totals"]["pnl"] is None
    assert s["explain"]["carry"] is None
    assert s["waterfall"] is None
    assert s["totals"]["by_currency"]["USD"]["pnl"] == 1.0
    u1 = next(x for x in lines if x["trade_id"] == "u1")
    assert u1["fx_missing"] is True
    assert u1["pnl_reporting"] is None


def test_quantity_or_priced_row_change_is_amended() -> None:
    a = [_row(0, "t", 10.0, qty=1), _row(1, "s", 10.0, priced="row-1")]
    b = [_row(0, "t", 10.0, qty=3), _row(1, "s", 12.0, priced="row-2")]
    lines = build_lines(a, b, {}, fx={}, reporting_currency="EUR")
    assert [x["category"] for x in lines] == ["amended", "amended"]
    assert lines[0]["error"]["changed"] == ["quantity"]
    assert lines[1]["error"]["changed"] == ["priced_row"]
    assert common_positions(a, b) == []


def test_factor_split_sum_and_cross_term() -> None:
    a = [_row(0, "c1", 100.0), _row(1, "c2", 50.0)]
    b = [_row(0, "c1", 110.0), _row(1, "c2", 47.0)]
    roll = {"p-c1": _row(0, "c1", 101.0), "p-c2": _row(1, "c2", 50.5)}
    f1 = Factor(
        key="curve:1",
        kind="curve",
        id="1",
        name="disc",
        change="changed",
        version_a=1,
        version_b=2,
        quotes_moved=0,
        rows={"p-c1": _row(0, "c1", 107.0), "p-c2": _row(1, "c2", 48.5)},
    )
    f2 = Factor(
        key="curve:2",
        kind="curve",
        id="2",
        name="fwd",
        change="quotes_moved",
        version_a=3,
        version_b=3,
        quotes_moved=2,
        rows={"p-c1": _row(0, "c1", 104.0)},  # c2 not priced by this pass
    )
    lines = build_lines(a, b, roll, factors=[f1, f2], fx={}, reporting_currency="EUR")
    c1, c2 = lines
    assert c1["factors"]["by_factor"] == {"curve:1": 6.0, "curve:2": 3.0}
    assert c1["factors"]["cross_term"] == 0.0  # market 9 = 6 + 3
    assert c2["factors"]["by_factor"] == {"curve:1": -2.0, "curve:2": None}
    assert c2["factors"]["cross_term"] is None
    s = summarize(lines, reporting_currency="EUR", factors=[f1, f2])
    ex = s["explain"]
    assert [f["pnl"] for f in ex["factors"]] == [4.0, 3.0]
    assert ex["market"] == 9.0 - 3.5
    assert ex["cross_term"] == pytest.approx(ex["market"] - 7.0)
    assert ex["factor_lines_missing"] == 1
    steps = [w["step"] for w in s["waterfall"]]
    assert steps[:5] == ["npv_a", "carry", "factor:curve:1", "factor:curve:2", "cross_term"]
    walk = s["waterfall"]
    assert sum(w["value"] for w in walk[1:-1]) == pytest.approx(
        walk[-1]["value"] - walk[0]["value"]
    )


def _content(
    sid: str, day: date, items: list[PinnedItem], quotes: dict[str, float]
) -> SnapshotContent:
    return SnapshotContent(
        id=sid,
        name=sid,
        as_of=day,
        content_hash=None,
        items={(i.kind, i.id): i for i in items},
        quotes=quotes,
    )


def test_snapshot_diff_and_factor_pins() -> None:
    disc_a = PinnedItem("curve", "c-disc", 1, "disc", {"points": [{"rate": 0.02}]})
    disc_b = PinnedItem("curve", "c-disc", 2, "disc", {"points": [{"rate": 0.0205}]})
    linked = PinnedItem("curve", "c-md", 4, "md", {"points": [{"quote_id": "EUR.OIS.1Y"}]})
    same = PinnedItem("index", "i-1", 1, "EURIBOR_6M", {})
    fix_a = PinnedItem("index", "i-2", 1, "ESTR", {"fixings": []})
    fix_b = PinnedItem("index", "i-2", 2, "ESTR", {"fixings": [{"date": "2026-11-19"}]})
    gone = PinnedItem("fx_spot", "f-1", 1, "EURUSD", {})
    new = PinnedItem("curve", "c-new", 1, "new", {"points": [{"quote_ids": ["EUR.OIS.2Y"]}]})
    a = _content("A", A_DAY, [disc_a, linked, same, gone, fix_a], {"EUR.OIS.1Y": 0.02})
    b = _content(
        "B", B_DAY, [disc_b, linked, same, new, fix_b], {"EUR.OIS.1Y": 0.021, "EUR.OIS.2Y": 0.03}
    )
    diff = diff_snapshots(a, b)
    changes = {c["key"]: c for c in diff["changes"]}
    assert set(changes) == {
        "curve:c-disc",
        "curve:c-md",
        "curve:c-new",
        "fx_spot:f-1",
        "index:i-2",
    }
    assert changes["curve:c-disc"]["change"] == "changed"
    assert changes["curve:c-disc"]["version_a"] == 1
    assert changes["curve:c-disc"]["version_b"] == 2
    assert changes["curve:c-md"]["change"] == "quotes_moved"
    assert changes["curve:c-md"]["quotes_moved"] == 1
    assert changes["curve:c-new"]["change"] == "added"
    assert changes["fx_spot:f-1"]["change"] == "removed"
    assert diff["quotes_moved"] == 2
    # The index (new fixings) is read at B's version by the roll pass, not a factor.
    roll = roll_overrides(diff)
    assert roll == [{"kind": "index", "id": "i-2", "version": 2}]
    factors = factor_changes(diff)
    assert [f["key"] for f in factors] == ["curve:c-disc", "curve:c-md", "curve:c-new"]
    assert factor_pin(changes["curve:c-disc"], "B", roll) == {
        "factor": "curve:c-disc",
        "quotes_from": {"snapshot_id": "B", "canonical_ids": []},
        "fixings_from": "B",
        "overrides": [*roll, {"kind": "curve", "id": "c-disc", "version": 2}],
    }
    assert "overrides" not in factor_pin(changes["curve:c-md"], "B")


def test_roll_quotes_answer_the_new_date() -> None:
    quotes = {("Q", A_DAY): (1.0, "s"), ("G", date(2026, 11, 13)): (2.0, "own")}
    rolled = roll_quotes(quotes, A_DAY, B_DAY)
    assert rolled[("Q", B_DAY)] == (1.0, "s")
    assert rolled[("Q", A_DAY)] == (1.0, "s")
    assert ("G", B_DAY) not in rolled  # a quote at an object's own date stays there
    assert roll_quotes(quotes, A_DAY, A_DAY) == quotes


async def test_derive_pin_rolls_and_keeps_an_ordinary_pin() -> None:
    base = MarketPin(
        snapshot_id=SID, name="EOD", as_of=A_DAY, item_count=1, quotes={("Q", A_DAY): (1.0, None)}
    )
    same = await derive_pin(None, "u", base, A_DAY, None)  # type: ignore[arg-type]
    assert same is base
    assert not is_derived(same, A_DAY)
    rolled = await derive_pin(
        None,  # type: ignore[arg-type]
        "u",
        base,
        B_DAY,
        {"overrides": [{"kind": "curve", "id": CID, "version": 3}]},
    )
    assert rolled.as_of == B_DAY
    assert rolled.quotes[("Q", B_DAY)] == (1.0, None)
    assert rolled.overrides == {"curve": {CID: 3}}
    assert is_derived(rolled, A_DAY)


def test_rewrite_with_overrides_reads_another_version() -> None:
    out, tables = rewrite_pinned(
        "SELECT id FROM app.curves AS c WHERE c.id = :id", SID, {"curve": {CID: 7}}
    )
    assert tables == ["curves"]
    assert f"msi.entity_id NOT IN ('{CID}')" in out
    assert f"(CAST('{CID}' AS uuid), 7)" in out
    # Other kinds are untouched by a curve override.
    plain, _ = rewrite_pinned("SELECT id FROM app.indices WHERE id = :id", SID, {"curve": {CID: 7}})
    assert "VALUES" not in plain
    with pytest.raises(ValueError, match="badly formed"):
        rewrite_pinned("SELECT id FROM app.curves", SID, {"curve": {"x'); DROP --": 1}})


def test_create_request_needs_one_pair() -> None:
    PnlReportCreate.model_validate({"book_id": CID, "run_a_id": CID, "run_b_id": SID})
    PnlReportCreate.model_validate({"book_id": CID, "snapshot_a_id": CID, "snapshot_b_id": SID})
    for bad in (
        {"book_id": CID},
        {"book_id": CID, "run_a_id": CID},
        {"book_id": CID, "run_a_id": CID, "run_b_id": SID, "snapshot_a_id": CID},
    ):
        with pytest.raises(ValueError, match=r"run_a_id|snapshot"):
            PnlReportCreate.model_validate(bad)


# --------------------------------------------------------------------------- cash


def _cash_row(position: str, cash: float | None, *, qty: float = 1.0) -> dict[str, Any]:
    return {
        "position_id": position,
        "status": "priced",
        "quantity": qty,
        "measures": {"cash": cash},
    }


def test_cash_leg_moves_settled_coupons_out_of_carry() -> None:
    # Payer: A values the coupon paid on B's date (+90 floating received), the
    # roll and B no longer hold it: without cash the carry would be -88.
    a = [_row(0, "p1", 1000.0, qty=2), _row(1, "p2", 50.0)]
    b = [_row(0, "p1", 915.0, qty=2), _row(1, "p2", 49.0)]
    roll = {"p-p1": _row(0, "p1", 911.0, qty=2), "p-p2": _row(1, "p2", 51.0)}
    cash = {"p-p1": _cash_row("p-p1", 90.0, qty=2), "p-p2": _cash_row("p-p2", 0.0)}
    scope = frozenset({"p-p1"})  # p2 cannot settle anything in the window: cash 0
    lines = build_lines(
        a, b, roll, fx={}, reporting_currency="EUR", cash_rows=cash, cash_scope=scope
    )
    p1, p2 = lines
    assert p1["cash"] == 180.0
    assert p1["carry"] == (1822.0 - 2000.0) + 180.0
    assert p1["market"] == 1830.0 - 1822.0
    assert p1["pnl"] == 1830.0 - 2000.0 + 180.0
    assert p1["pnl"] == p1["carry"] + p1["market"]
    assert p2["cash"] == 0.0
    s = summarize(lines, reporting_currency="EUR")
    eur = s["totals"]["by_currency"]["EUR"]
    assert eur["cash"] == 180.0
    # NPV B - NPV A = P&L - cash + unpriced.
    assert eur["npv_b"] - eur["npv_a"] == pytest.approx(eur["pnl"] - eur["cash"] + eur["unpriced"])
    steps = {w["step"]: w["value"] for w in s["waterfall"]}
    assert steps["cash_settled"] == -180.0
    walk = s["waterfall"]
    assert sum(w["value"] for w in walk[1:-1]) == pytest.approx(
        walk[-1]["value"] - walk[0]["value"]
    )
    assert s["counts"]["cash_not_available"] == 0
    # A residual line keeps the cash in its residual.
    lines = build_lines(a, b, {}, fx={}, reporting_currency="EUR", cash_rows=cash, cash_scope=scope)
    assert lines[0]["residual"] == 1830.0 - 2000.0 + 180.0


def test_cash_in_window_by_product() -> None:
    after, until = date(2026, 11, 19), date(2026, 11, 20)
    swap = {
        "fixed_leg_flows": [
            {"payment_date": "2026-11-20", "amount": 30.0},
            {"payment_date": "2027-11-20", "amount": 30.0},
        ],
        "floating_leg_flows": [
            {"payment_date": "2026-11-19", "amount": 99.0},  # paid on A's date: in A already
            {"payment_date": "2026-11-20", "amount": 25.0},
        ],
    }
    assert cash_in_window("swaps_ir", swap, {"swap_type": "Payer"}, after=after, until=until) == (
        -5.0,
        2,
    )
    assert cash_in_window("swaps_ir", swap, {"swap_type": "Receiver"}, after=after, until=until)[
        0
    ] == pytest.approx(5.0)
    assert cash_in_window("swaps_ir", swap, {}, after=after, until=until) == (None, 0)
    bond = {
        "cashflows": [
            {
                "flow_type": "FlowInterest",
                "flow": {"accrual_end_date": "2026-11-20", "amount": 2.5},
            },
            {"flow_type": "FlowNotional", "flow": {"date": "2026-11-20", "amount": 100.0}},
            {
                "flow_type": "FlowInterest",
                "flow": {"accrual_end_date": "2027-05-20", "amount": 2.5},
            },
        ]
    }
    assert cash_in_window("bonds_fixed", bond, None, after=after, until=until) == (102.5, 2)
    commodity = {
        "legs": [
            {
                "npv": 100.0,
                "flows": [{"payment_date": "2026-11-20", "amount": 60.0, "present_value": 59.0}],
            },
            {
                "npv": -95.0,
                "flows": [{"payment_date": "2026-11-20", "amount": 55.0, "present_value": 54.0}],
            },
        ]
    }
    assert cash_in_window("commodity_swaps", commodity, None, after=after, until=until) == (5.0, 2)
    fx = {"npv": 12.0, "maturity_date": "2026-11-20"}
    assert cash_in_window("fx_forwards", fx, None, after=after, until=until) == (12.0, 1)
    assert cash_in_window(
        "fx_forwards", {**fx, "maturity_date": "2026-12-20"}, None, after=after, until=until
    ) == (0.0, 0)
    assert cash_in_window("swaptions", {}, None, after=after, until=until) == (0.0, 0)
    for kind in ("cds", "swaps_inflation", "equity_options"):
        assert cash_in_window(kind, {"npv": 1.0}, None, after=after, until=until) == (None, 0)


def test_cash_scope_unavailable_products_and_schedule_filter() -> None:
    a = [_row(0, "c", 10.0, kind="cds"), _row(1, "s", 10.0)]
    b = [_row(0, "c", 11.0, kind="cds"), _row(1, "s", 11.0)]
    roll = {"p-c": _row(0, "c", 10.5, kind="cds"), "p-s": _row(1, "s", 10.5)}
    lines = build_lines(a, b, roll, fx={}, reporting_currency="EUR", cash_scope=frozenset())
    assert [x["cash"] for x in lines] == [None, 0.0]
    assert summarize(lines, reporting_currency="EUR")["counts"]["cash_not_available"] == 1
    # No window at all: nothing computed.
    assert build_lines(a, b, roll, fx={}, reporting_currency="EUR")[1]["cash"] is None

    after, until = date(2026, 11, 19), date(2026, 11, 20)
    swap = {
        "effective_date": "2024-05-20",
        "termination_date": "2029-05-20",
        "fixed_leg": {"schedule": {"frequency": "Annual"}},
        "floating_leg": {"schedule": {"frequency": "Semiannual"}},
    }
    assert may_pay_between("swaps_ir", swap, after, until)  # pays 2026-11-20
    quiet = {**swap, "effective_date": "2024-02-03", "termination_date": "2029-02-03"}
    assert not may_pay_between("swaps_ir", quiet, after, until)  # pays on the 3rd
    assert may_pay_between("swaps_ir", {**quiet, "floating_leg": {}}, after, until)  # unsure
    assert may_pay_between("swaps_ir", None, after, until)
    bond = {"issue_date": "2025-02-23", "termination_date": "2030-02-23", "frequency": "Quarterly"}
    assert may_pay_between("bonds_fixed", bond, after, until)  # 11-23: within the margin
    fx = {"maturity_date": "2027-01-15"}
    assert not may_pay_between("fx_forwards", fx, after, until)
    assert schedule_dates(date(2026, 1, 31), date(2026, 7, 31), 3) == [
        date(2026, 1, 31),
        date(2026, 4, 30),
        date(2026, 7, 31),
    ]
