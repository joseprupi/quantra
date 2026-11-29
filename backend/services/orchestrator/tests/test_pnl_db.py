"""P&L reports against a real Postgres (``orchestrator_db`` lane).

Same environment as ``test_runs_db.py`` (schema at app head 0027). No engine:
the batch product of ``swaps_ir`` is replaced by a fake whose NPV reads the
market the run sees: ``notional + 10 x LEVEL + 0.5 x (days since 2025-01-01)``,
where ``LEVEL`` is a quote a curve links to (frozen by each snapshot) and the
date is the run's ``as_of``. So the roll pass (snapshot A at B's date) moves
by the date only (carry = 0.5 x days) and run B by the level too (market =
10 x the level move). Everything else is the real code on the real schema:
the report queue, the runner step, the roll and factor passes as runs, the
arithmetic, lines, CSV, delete.
"""

from __future__ import annotations

import csv
import io
import os
import secrets
import uuid
from collections.abc import AsyncIterator, Sequence
from datetime import date
from types import SimpleNamespace
from typing import Any

import pytest
import pytest_asyncio
from fastapi import FastAPI, HTTPException
from httpx import ASGITransport, AsyncClient
from pydantic import BaseModel
from sqlalchemy import text
from sqlalchemy.ext.asyncio import create_async_engine

from quantra_common.engine_client import EngineClient, EngineRpc
from quantra_common.settings import Environment, LogLevel
from quantra_common.types.market_data import ResolvedQuote
from quantra_orchestrator.app import create_app
from quantra_orchestrator.auth.api_keys import SqlApiKeyLookup, hash_api_key
from quantra_orchestrator.md import get_md_client
from quantra_orchestrator.pnl.worker import advance_reports
from quantra_orchestrator.runs import executor as executor_mod
from quantra_orchestrator.runs import store
from quantra_orchestrator.runs.executor import RunDeps, execute_task
from quantra_orchestrator.runs.products import BATCH_PRODUCTS, BatchProduct, PreparedMarket
from quantra_orchestrator.settings import OrchestratorSettings

pytestmark = pytest.mark.orchestrator_db

DAY_A = date(2025, 1, 15)
DAY_B = date(2025, 1, 17)
LEVEL = "PNL.TEST.LEVEL"
COUPON = date(2025, 1, 16)


def _env(name: str) -> str:
    value = os.environ.get(name)
    if not value:
        pytest.skip(f"Set {name} to run the P&L report DB integration tests.")
    return value


class _NoEngine(EngineClient):
    async def call(self, rpc: EngineRpc, request_bytes: bytes) -> bytes:
        raise AssertionError("the fake product never calls the engine")


class _FakeMd:
    """LEVEL = 1.0 on day A, 2.0 on day B (what each snapshot freezes)."""

    async def resolve_quotes(self, ids: list[str], as_of: Any, **_: Any) -> list[ResolvedQuote]:
        day = as_of.date() if hasattr(as_of, "date") and callable(as_of.date) else as_of
        value = 1.0 if day == DAY_A else 2.0
        return [
            ResolvedQuote(canonical_id=i, found=True, value=value, source="test")
            if i == LEVEL
            else ResolvedQuote(canonical_id=i, found=False)
            for i in ids
        ]


class _Result(BaseModel):
    npv: float
    fair_rate: float
    fixed_leg_flows: list[dict[str, Any]] = []
    floating_leg_flows: list[dict[str, Any]] = []


class _Req(BaseModel):
    swap_id: str
    as_of: date


class _FakeSwaps:
    def __init__(self) -> None:
        self.as_ofs: list[date] = []

    async def prepare(
        self, _pid: str, *, as_of: date, md: Any, ro: Any, **_k: Any
    ) -> PreparedMarket:
        level = (await md.resolve_quotes([LEVEL], as_of))[0]
        self.as_ofs.append(as_of)
        # Like a floating leg: at B's date the fixing of day A must be known
        # (read through the run's pinned engine, as an assembler reads an index).
        async with ro.connect() as conn:
            bodies = [
                r[0]
                for r in (
                    await conn.execute(
                        text("SELECT body FROM app.indices AS i WHERE i.name = 'PNL fix'")
                    )
                ).all()
            ]
        fixed = {f["date"] for b in bodies for f in (b or {}).get("fixings", [])}
        if as_of > DAY_A and DAY_A.isoformat() not in fixed:
            exc = HTTPException(status_code=422, detail="Missing required historical fixing")
            exc.code = "missing_required_fixing"  # type: ignore[attr-defined]
            raise exc
        if not level.found:
            exc = HTTPException(status_code=422, detail="LEVEL not in the snapshot")
            exc.code = "quote_not_found"  # type: ignore[attr-defined]
            raise exc
        return PreparedMarket(
            SimpleNamespace(level=float(level.value), as_of=as_of),  # type: ignore[arg-type]
            {},
        )

    async def price(
        self, _engine: Any, items: Sequence[Any], _shared: dict[str, Any]
    ) -> list[_Result]:
        if any(str(i.trade["name"]).startswith("bad") for i in items):
            exc = HTTPException(status_code=422, detail="refused")
            exc.code = "engine_invalid_request"  # type: ignore[attr-defined]
            raise exc
        out = []
        for i in items:
            days = (i.market.as_of - date(2025, 1, 1)).days
            npv = float(i.trade["swap"]["notional"]) + 10.0 * i.market.level + 0.5 * days
            # A floating coupon of 3 paid on 2025-01-16 (between the two days).
            flows = (
                [{"payment_date": "2025-01-16", "amount": 3.0}] if i.market.as_of < COUPON else []
            )
            out.append(_Result(npv=npv, fair_rate=0.03, floating_leg_flows=flows))
        return out

    def product(self) -> BatchProduct:
        return BatchProduct(
            "swaps_ir",
            self.prepare,
            lambda i, n, r: {"id": i, "name": n, "swap": r},
            self.price,
            lambda pid, as_of, snap, flows: _Req(swap_id=pid, as_of=as_of),
        )


@pytest_asyncio.fixture
async def stack(monkeypatch: pytest.MonkeyPatch) -> AsyncIterator[dict[str, Any]]:
    ro = create_async_engine(_env("QUANTRA_ORCHESTRATOR_TEST_APP_RO_DSN"))
    rw = create_async_engine(_env("QUANTRA_ORCHESTRATOR_TEST_APP_RW_DSN"))
    admin = create_async_engine(
        _env("QUANTRA_ORCHESTRATOR_TEST_ADMIN_DSN"), isolation_level="AUTOCOMMIT"
    )
    uid = f"pnl-it-{uuid.uuid4().hex}"
    raw_key = f"qkk_pnl_{secrets.token_urlsafe(20)}"
    async with admin.begin() as conn:
        await conn.execute(
            text(
                "INSERT INTO app.users (uid, email, display_name, tier) "
                "VALUES (:u, :e, 'pnl', 'free')"
            ),
            {"u": uid, "e": f"{uid}@example.com"},
        )
        await conn.execute(
            text(
                "INSERT INTO app.api_keys (id, owner_uid, name, key_hash) "
                "VALUES (:id, :u, 'pnl', :h)"
            ),
            {"id": str(uuid.uuid4()), "u": uid, "h": hash_api_key(raw_key)},
        )
    settings = OrchestratorSettings(
        env=Environment.DEV, log_level=LogLevel.WARNING, build_sha="pnl"
    )
    app: FastAPI = create_app(
        settings, api_key_lookup=SqlApiKeyLookup(ro), app_rw_engine=rw, app_ro_engine=ro
    )
    md = _FakeMd()
    app.dependency_overrides[get_md_client] = lambda: md
    fake = _FakeSwaps()
    monkeypatch.setitem(BATCH_PRODUCTS, "swaps_ir", fake.product())
    monkeypatch.setattr(executor_mod, "BATCH_PRODUCTS", BATCH_PRODUCTS)
    deps = RunDeps(
        app=app,
        rw=rw,
        ro=ro,
        engine=_NoEngine(),
        settings=settings,
        runner_id=f"pnl-runner-{uid[-6:]}",
        heartbeat_s=0.2,
        flush_every=3,
    )
    async with AsyncClient(
        transport=ASGITransport(app=app),
        base_url="http://testserver",
        headers={"X-API-Key": raw_key},
    ) as ac:
        try:
            yield {"ac": ac, "uid": uid, "deps": deps, "fake": fake, "admin": admin}
        finally:
            async with admin.begin() as conn:
                await conn.execute(text("DELETE FROM app.runs WHERE owner_uid = :u"), {"u": uid})
                for table in (
                    "pnl_reports",
                    "pricing_history",
                    "positions",
                    "books",
                    "market_snapshots",
                    "swaps_ir",
                    "curves",
                    "indices",
                    "entity_versions",
                    "api_keys",
                ):
                    await conn.execute(
                        text(f"DELETE FROM app.{table} WHERE owner_uid = :u"),  # noqa: S608
                        {"u": uid},
                    )
                await conn.execute(text("DELETE FROM app.users WHERE uid = :u"), {"u": uid})
            for engine in (ro, rw, admin):
                await engine.dispose()


def _curve(name: str, rate: float = 0.02) -> dict[str, Any]:
    return {
        "name": name,
        "currency": "EUR",
        "day_counter": "Actual365Fixed",
        "helper_kind": "ZeroRatePoint",
        "reference_date": DAY_A.isoformat(),
        "points": [
            {"date": "2026-01-15", "rate": rate},
            {"date": "2030-01-15", "quote_id": LEVEL},
        ],
        "body": {},
    }


async def _swap(
    ac: AsyncClient, name: str, notional: float, pricing: dict[str, Any]
) -> dict[str, Any]:
    body = {
        "name": name,
        "request": {
            "pricing": pricing,
            "notional": notional,
            "currency": "EUR",
            "swap_type": "Payer",
        },
        "trade_info": {"counterparty": "ACME" if notional < 1500 else "Globex"},
    }
    resp = await ac.post("/v1/swaps/ir", json=body)
    assert resp.status_code == 201, resp.text
    return dict(resp.json())


async def _drain_runs(deps: RunDeps) -> int:
    executed = 0
    while True:
        task = await store.claim_task(deps.rw, deps.runner_id)
        if task is None:
            planned = await store.plan_next_run(
                deps.rw,
                deps.runner_id,
                batch_kinds=("swaps_ir",),
                task_batches=2,
                per_trade_task=100,
            )
            if planned is None:
                for run_id in await store.runs_to_sweep(deps.ro):
                    await store.maybe_finalize(deps.rw, run_id)
                return executed
            if planned["tasks"] == 0:
                await store.maybe_finalize(deps.rw, planned["id"])
            continue
        await execute_task(deps, task)
        executed += 1


async def _drain(deps: RunDeps) -> None:
    """The runner loop until nothing moves: step reports, plan / execute runs."""

    for _ in range(50):
        moved = await advance_reports(deps)
        executed = await _drain_runs(deps)
        if not moved and not executed:
            return
    raise AssertionError("the runner loop did not settle")


async def _world(ac: AsyncClient) -> dict[str, Any]:
    """Book with 6 trades on day A; on day B: +2 new, -1 removed, 1 amended, LEVEL moved."""

    curve = (await ac.post("/v1/curves", json=_curve("Level curve"))).json()
    index = (
        await ac.post(
            "/v1/indices",
            json={"name": "PNL fix", "kind": "IBOR", "currency": "EUR", "body": {"fixings": []}},
        )
    ).json()
    book = (await ac.post("/v1/books", json={"name": "PnL desk", "currency": "EUR"})).json()
    # The trades read the curve and the index by id, as saved trades do.
    pricing = {"curves": [{"id": curve["id"]}], "index_id": index["id"]}
    trades = [await _swap(ac, f"t-{i}", 1000.0 + 100 * i, pricing) for i in range(5)]
    trades.append(await _swap(ac, "bad-0", 999.0, pricing))
    # A market object no trade of the book reads: its changes are not the book's.
    unrelated = (await ac.post("/v1/curves", json=_curve("Unrelated curve"))).json()
    added = await ac.post(
        f"/v1/books/{book['id']}/positions",
        json={
            "positions": [
                {"product_kind": "swaps_ir", "trade_id": t["id"], "quantity": 2} for t in trades
            ]
        },
    )
    assert added.status_code == 201, added.text
    snap_a = await ac.post(
        "/v1/market-snapshots", json={"name": "A", "as_of": DAY_A.isoformat(), "scope": "all"}
    )
    assert snap_a.status_code == 201, snap_a.text
    run_a = (
        await ac.post(
            "/v1/runs", json={"book_id": book["id"], "market_snapshot_id": snap_a.json()["id"]}
        )
    ).json()
    return {
        "pricing": pricing,
        "unrelated": unrelated,
        "index": index,
        "curve": curve,
        "book": book,
        "trades": trades,
        "snap_a": snap_a.json(),
        "run_a": run_a,
    }


async def _day_b(ac: AsyncClient, world: dict[str, Any]) -> dict[str, Any]:
    book, trades = world["book"], world["trades"]
    new = [
        await _swap(ac, "n-0", 3000.0, world["pricing"]),
        await _swap(ac, "n-1", 4000.0, world["pricing"]),
    ]
    resp = await ac.post(
        f"/v1/books/{book['id']}/positions",
        json={"positions": [{"product_kind": "swaps_ir", "trade_id": t["id"]} for t in new]},
    )
    assert resp.status_code == 201, resp.text
    listed = (await ac.get(f"/v1/books/{book['id']}/positions", params={"limit": 100})).json()
    by_trade = {p["trade_id"]: p for p in listed["items"]}
    removed = by_trade[trades[4]["id"]]
    gone = await ac.post(
        f"/v1/books/{book['id']}/positions:remove", json={"position_ids": [removed["id"]]}
    )
    assert gone.status_code in (200, 204), gone.text
    amended = await ac.patch(
        f"/v1/swaps/ir/{trades[3]['id']}",
        json={
            "request": {
                "pricing": world["pricing"],
                "notional": 5000.0,
                "currency": "EUR",
                "swap_type": "Payer",
            }
        },
    )
    assert amended.status_code == 200, amended.text
    touched = await ac.patch(
        f"/v1/curves/{world['unrelated']['id']}", json={"name": "Unrelated curve v2"}
    )
    assert touched.status_code == 200, touched.text
    fixing = await ac.patch(
        f"/v1/indices/{world['index']['id']}",
        json={"body": {"fixings": [{"date": DAY_A.isoformat(), "value": 0.03}]}},
    )
    assert fixing.status_code == 200, fixing.text
    snap_b = await ac.post(
        "/v1/market-snapshots", json={"name": "B", "as_of": DAY_B.isoformat(), "scope": "all"}
    )
    assert snap_b.status_code == 201, snap_b.text
    return {"new": new, "snap_b": snap_b.json()}


async def test_report_explains_carry_market_and_trade_set(stack: dict[str, Any]) -> None:  # noqa: PLR0915
    ac: AsyncClient = stack["ac"]
    world = await _world(ac)
    await _drain(stack["deps"])
    b = await _day_b(ac, world)

    created = await ac.post(
        "/v1/pnl-reports",
        json={
            "book_id": world["book"]["id"],
            "snapshot_a_id": world["snap_a"]["id"],
            "snapshot_b_id": b["snap_b"]["id"],
            "explain_by_factor": True,
        },
    )
    assert created.status_code == 202, created.text
    report = created.json()
    assert report["status"] == "queued"
    assert report["run_a_id"] == world["run_a"]["id"]  # the run on snapshot A is reused
    assert report["as_of_a"] == DAY_A.isoformat()
    assert report["as_of_b"] == DAY_B.isoformat()
    changes = report["context"]["market_changes"]
    assert [(c["kind"], c["change"], c["in_roll"]) for c in changes] == [
        ("curve", "quotes_moved", False),
        ("index", "changed", True),
    ]
    assert changes[0]["name"] == "Level curve"
    roll_pin = report["context"]["roll_pin"]
    assert roll_pin == {
        "overrides": [{"kind": "index", "id": world["index"]["id"], "version": 2}],
        # The roll reads the index fixings B froze from market-data series.
        "fixings_from": report["context"]["snapshot_b"]["id"],
    }
    assert report["context"]["quotes_moved"] == 1
    assert [f["key"] for f in report["factor_runs"]] == [changes[0]["key"]]

    await _drain(stack["deps"])
    report = (await ac.get(f"/v1/pnl-reports/{report['id']}")).json()
    assert report["status"] == "done", report
    assert report["progress"]["stage"] == "finished"
    assert report["progress"]["runs"]["b"]["status"] == "done"  # live, in progress
    assert "status" not in report["context"]["runs"]["b"]
    assert report["fx_missing_currencies"] == []
    assert report["context"]["referenced_objects"] == 2
    assert report["roll_run_id"]
    assert report["counts"] == {
        "lines": 8,
        "common": 4,
        "new": 2,
        "removed": 1,
        "amended": 1,
        "ok": 7,
        "residual": 0,
        "excluded": 1,
        "fx_missing": 0,
        "cash_not_available": 0,
    }
    ex = report["explain"]
    # 3 common priced trades x quantity 2: carry 0.5 x 2 days + the coupon of 3
    # received on 2025-01-16 (the cash pass at day A), market 10 x (2 - 1).
    assert ex["cash"] == pytest.approx(3 * 2 * 3.0)
    assert ex["carry"] == pytest.approx(3 * 2 * 1.0 + ex["cash"])
    assert ex["market"] == pytest.approx(3 * 2 * 10.0)
    assert ex["residual"] == 0.0
    assert ex["new"] == pytest.approx(3000 + 20 + 8 + 4000 + 20 + 8)
    assert ex["removed"] == pytest.approx(-2 * (1400 + 10 + 7))
    assert ex["amended"] == pytest.approx(2 * ((5000 + 20 + 8) - (1300 + 10 + 7)))
    assert ex["factors"][0]["pnl"] == pytest.approx(ex["market"])
    assert ex["cross_term"] == pytest.approx(0.0, abs=1e-9)
    walk = report["waterfall"]
    assert sum(w["value"] for w in walk[1:-1]) == pytest.approx(
        walk[-1]["value"] - walk[0]["value"]
    )
    assert report["totals"]["pnl"] == pytest.approx(ex["pnl"])
    assert {b_["key"] for b_ in report["breakdowns"]["by_counterparty"]} == {"ACME", "Globex"}
    assert report["top_refused"][0]["trade_name"] == "bad-0"

    roll = (await ac.get(f"/v1/runs/{report['roll_run_id']}")).json()
    assert roll["kind"] == "pnl_roll"
    assert roll["as_of"] == DAY_B.isoformat()
    assert roll["market_snapshot_id"] == world["snap_a"]["id"]
    assert roll["progress"]["total"] == 3
    assert roll["pnl_report_id"] == report["id"]
    assert roll["pin"] == roll_pin  # the fixing of day A is read at B's version
    listed_runs = (await ac.get("/v1/runs", params={"book_id": world["book"]["id"]})).json()
    assert {r["kind"] for r in listed_runs["items"]} == {"valuation"}
    passes = (await ac.get("/v1/runs", params={"pnl_report_id": report["id"]})).json()
    assert len(passes["items"]) == 3  # the roll, the cash pass, one factor
    cash_run = (await ac.get(f"/v1/runs/{report['cash_run_id']}")).json()
    assert cash_run["as_of"] == DAY_A.isoformat()
    assert cash_run["pin"] == {
        "cash_window": {"after": DAY_A.isoformat(), "until": DAY_B.isoformat()}
    }
    cash_results = (await ac.get(f"/v1/runs/{cash_run['id']}/results")).json()["items"]
    assert {r["measures"]["cash"] for r in cash_results} == {3.0}
    assert all(r["flows"] is None for r in cash_results)  # only the sum is kept
    rerun = await ac.post(f"/v1/runs/{roll['id']}:rerun-failed")
    assert rerun.json()["code"] in ("run_not_rerunnable", "run_nothing_to_rerun")

    lines = (
        await ac.get(
            f"/v1/pnl-reports/{report['id']}/lines", params={"sort": "-abs_pnl", "limit": 3}
        )
    ).json()
    assert lines["page"]["total"] == 8
    assert lines["totals"] == {"ok": 7, "residual": 0, "excluded": 1}
    assert [x["trade_name"] for x in lines["items"]] == ["t-3", "n-1", "n-0"]
    common = (
        await ac.get(f"/v1/pnl-reports/{report['id']}/lines", params={"category": "common"})
    ).json()["items"]
    t0 = next(x for x in common if x["trade_name"] == "t-0")
    assert t0["npv_a"] == pytest.approx(2 * (1000 + 10 + 7))
    assert t0["npv_roll"] == pytest.approx(2 * (1000 + 10 + 8))
    assert t0["npv_b"] == pytest.approx(2 * (1000 + 20 + 8))
    assert t0["cash"] == pytest.approx(6.0)
    assert t0["carry"] == pytest.approx(2.0 + 6.0)
    assert t0["pnl"] == pytest.approx(t0["npv_b"] - t0["npv_a"] + t0["cash"])
    assert t0["market"] == pytest.approx(20.0)
    assert t0["counterparty"] == "ACME"
    assert t0["driver"].startswith("market")
    found = (await ac.get(f"/v1/pnl-reports/{report['id']}/lines", params={"q": "bad"})).json()
    assert [x["status"] for x in found["items"]] == ["excluded"]
    assert (
        await ac.get(f"/v1/pnl-reports/{report['id']}/lines", params={"sort": "x"})
    ).status_code == 422

    exported = await ac.get(f"/v1/pnl-reports/{report['id']}/export.csv")
    assert exported.status_code == 200
    rows = list(csv.DictReader(io.StringIO(exported.text)))
    assert len(rows) == 8
    assert {r["category"] for r in rows} == {"common", "new", "removed", "amended"}

    listed = (await ac.get("/v1/pnl-reports", params={"book_id": world["book"]["id"]})).json()
    assert [r["id"] for r in listed["items"]] == [report["id"]]
    assert listed["items"][0]["top_movers"] is None  # the list leaves the big parts out

    deleted = await ac.delete(f"/v1/pnl-reports/{report['id']}")
    assert deleted.status_code == 204
    gone = await ac.get(f"/v1/pnl-reports/{report['id']}")
    assert gone.json()["code"] == "pnl_report_not_found"


async def test_report_validation(stack: dict[str, Any]) -> None:
    ac: AsyncClient = stack["ac"]
    world = await _world(ac)
    await _drain(stack["deps"])
    run_a = world["run_a"]["id"]
    other = (await ac.post("/v1/books", json={"name": "Other", "currency": "EUR"})).json()
    mismatch = await ac.post(
        "/v1/pnl-reports", json={"book_id": other["id"], "run_a_id": run_a, "run_b_id": run_a}
    )
    assert mismatch.json()["code"] == "pnl_runs_not_comparable"
    same = await ac.post(
        "/v1/pnl-reports",
        json={"book_id": world["book"]["id"], "run_a_id": run_a, "run_b_id": run_a},
    )
    assert same.json()["code"] == "pnl_runs_not_comparable"
    missing = await ac.post(
        "/v1/pnl-reports",
        json={"book_id": world["book"]["id"], "run_a_id": run_a, "run_b_id": str(uuid.uuid4())},
    )
    assert missing.status_code == 404
    assert missing.json()["code"] == "run_not_found"
    neither = await ac.post("/v1/pnl-reports", json={"book_id": world["book"]["id"]})
    assert neither.status_code == 422

    # Too many changed objects for a factor split.
    snap_0 = (
        await ac.post(
            "/v1/market-snapshots", json={"name": "S0", "as_of": DAY_A.isoformat(), "scope": "all"}
        )
    ).json()  # before the curves the "wide" trade reads
    curves = [(await ac.post("/v1/curves", json=_curve(f"C{i}"))).json() for i in range(21)]
    wide = await _swap(ac, "wide", 1.0, {"curves": [{"id": c["id"]} for c in curves]})
    added = await ac.post(
        f"/v1/books/{world['book']['id']}/positions",
        json={"positions": [{"product_kind": "swaps_ir", "trade_id": wide["id"]}]},
    )
    assert added.status_code == 201, added.text
    snap_1 = (
        await ac.post(
            "/v1/market-snapshots", json={"name": "S1", "as_of": DAY_A.isoformat(), "scope": "all"}
        )
    ).json()
    for c in curves:
        patched = await ac.patch(f"/v1/curves/{c['id']}", json={"name": c["name"] + "x"})
        assert patched.status_code == 200, patched.text
    snap_2 = (
        await ac.post(
            "/v1/market-snapshots", json={"name": "S2", "as_of": DAY_B.isoformat(), "scope": "all"}
        )
    ).json()
    too_many = await ac.post(
        "/v1/pnl-reports",
        json={
            "book_id": world["book"]["id"],
            "snapshot_a_id": snap_1["id"],
            "snapshot_b_id": snap_2["id"],
            "explain_by_factor": True,
        },
    )
    assert too_many.status_code == 422, too_many.text
    assert too_many.json()["code"] == "pnl_too_many_factors"
    # Refused before anything was queued: no run on either snapshot.
    for snap in (snap_1, snap_2):
        queued = (await ac.get("/v1/runs", params={"market_snapshot_id": snap["id"]})).json()
        assert queued["items"] == []
    reversed_ = await ac.post(
        "/v1/pnl-reports",
        json={
            "book_id": world["book"]["id"],
            "snapshot_a_id": snap_2["id"],
            "snapshot_b_id": snap_1["id"],
        },
    )
    assert reversed_.json()["code"] == "pnl_runs_not_comparable"

    # Snapshot S0 does not hold the curves the "wide" trade reads.
    partial = {"book_id": world["book"]["id"], "snapshot_a_id": snap_0["id"]}
    incomplete = await ac.post("/v1/pnl-reports", json={**partial, "snapshot_b_id": snap_2["id"]})
    assert incomplete.status_code == 422, incomplete.text
    assert incomplete.json()["code"] == "snapshot_incomplete"
    allowed = await ac.post(
        "/v1/pnl-reports",
        json={**partial, "snapshot_b_id": snap_2["id"], "allow_partial": True},
    )
    assert allowed.status_code == 202, allowed.text
    run_on_s0 = (await ac.get(f"/v1/runs/{allowed.json()['run_a_id']}")).json()
    assert run_on_s0["config"]["allow_partial"] is True

    # A run that fails makes the report fail with the reason.
    report = (
        await ac.post(
            "/v1/pnl-reports",
            json={
                "book_id": world["book"]["id"],
                "snapshot_a_id": snap_1["id"],
                "snapshot_b_id": snap_2["id"],
            },
        )
    ).json()
    assert report["status"] == "queued"
    await ac.post(f"/v1/runs/{report['run_b_id']}:cancel")
    await _drain(stack["deps"])
    failed = (await ac.get(f"/v1/pnl-reports/{report['id']}")).json()
    assert failed["status"] == "failed"
    assert failed["error"]["code"] == "pnl_run_not_usable"


async def test_market_object_lists_take_q(stack: dict[str, Any]) -> None:
    ac: AsyncClient = stack["ac"]
    first = (await ac.post("/v1/curves", json=_curve("EUR ESTR discount (q test)"))).json()
    await ac.post("/v1/curves", json=_curve("USD SOFR (q test)"))
    found = (await ac.get("/v1/curves", params={"q": "estr disc"})).json()["items"]
    assert [c["name"] for c in found] == ["EUR ESTR discount (q test)"]
    by_id = (await ac.get("/v1/curves", params={"q": first["id"]})).json()["items"]
    assert [c["id"] for c in by_id] == [first["id"]]
    literal = (await ac.get("/v1/curves", params={"q": "q_test"})).json()["items"]
    assert literal == []  # "_" is a character, not a wildcard
    snaps = await ac.post(
        "/v1/market-snapshots", json={"name": "Q snap", "as_of": DAY_A.isoformat(), "scope": "all"}
    )
    assert snaps.status_code == 201
    listed = (await ac.get("/v1/market-snapshots", params={"q": "q sn"})).json()["items"]
    assert [s["name"] for s in listed] == ["Q snap"]
