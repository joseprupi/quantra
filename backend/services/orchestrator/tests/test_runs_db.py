"""Valuation runs against a real Postgres (``orchestrator_db`` lane).

Same environment as ``test_portfolio_db_integration.py``
(``QUANTRA_ORCHESTRATOR_TEST_APP_RO_DSN``, ``..._APP_RW_DSN``, ``..._ADMIN_DSN``;
schema at app head 0027). No engine: the batch product the runner uses for
``swaps_ir`` is replaced by a fake that refuses any batch holding a trade
named ``bad*``; everything else (queue, planning into tasks, claiming,
results, history rows, progress, finalisation, cancel, rerun, stale
recovery, paging, summary, CSV) is the real code on the real schema.
"""

from __future__ import annotations

import csv
import io
import json
import os
import secrets
import uuid
from collections.abc import AsyncIterator, Sequence
from datetime import date
from typing import Any, cast

import pytest
import pytest_asyncio
from fastapi import FastAPI, HTTPException
from httpx import ASGITransport, AsyncClient
from pydantic import BaseModel
from sqlalchemy import text
from sqlalchemy.ext.asyncio import create_async_engine

from quantra_common.engine_client import (
    EngineClient,
    EngineOverloadedError,
    EngineRpc,
    EngineTimeoutError,
)
from quantra_common.settings import Environment, LogLevel
from quantra_common.types.market_data import ResolvedQuote
from quantra_orchestrator.app import create_app
from quantra_orchestrator.auth.api_keys import SqlApiKeyLookup, hash_api_key
from quantra_orchestrator.md import get_md_client
from quantra_orchestrator.pricing._translator import ResolvedMarketData
from quantra_orchestrator.pricing.history import record_pricing_call
from quantra_orchestrator.runs import executor as executor_mod
from quantra_orchestrator.runs import store
from quantra_orchestrator.runs.executor import RunDeps, execute_task
from quantra_orchestrator.runs.products import BATCH_PRODUCTS, BatchProduct, PreparedMarket
from quantra_orchestrator.settings import OrchestratorSettings

pytestmark = pytest.mark.orchestrator_db

AS_OF = date(2025, 1, 15)


def _env(name: str) -> str:
    value = os.environ.get(name)
    if not value:
        pytest.skip(f"Set {name} to run the valuation-run DB integration tests.")
    return value


class _NoEngine(EngineClient):
    async def call(self, rpc: EngineRpc, request_bytes: bytes) -> bytes:
        raise AssertionError("the fake product never calls the engine")


class _FakeMd:
    async def resolve_quotes(self, ids: list[str], as_of: Any, **_: Any) -> list[ResolvedQuote]:
        return [ResolvedQuote(canonical_id=i, found=False) for i in ids]


class _Result(BaseModel):
    npv: float
    fair_rate: float
    fixed_leg_flows: list[dict[str, float]]


class _Req(BaseModel):
    swap_id: str
    as_of: date


def _refused() -> HTTPException:
    exc = HTTPException(status_code=422, detail="the engine refused the batch")
    exc.code = "engine_invalid_request"  # type: ignore[attr-defined]
    return exc


class _FakeSwaps:
    def __init__(self) -> None:
        self.batches: list[int] = []
        self.prepared = 0
        self.busy_left = 0  # engine refusals (every worker busy) still to answer

    async def prepare(self, _pid: str, **_k: Any) -> PreparedMarket:
        self.prepared += 1
        return PreparedMarket(cast("ResolvedMarketData", object()), {})

    async def price(
        self,
        _engine: Any,
        items: Sequence[Any],
        _shared: dict[str, Any],
    ) -> list[_Result]:
        self.batches.append(len(items))
        if any(str(i.trade["name"]).startswith("bad") for i in items):
            raise _refused()
        names = [str(i.trade["name"]) for i in items]
        if any(n.startswith("busy") for n in names) and self.busy_left > 0:
            self.busy_left -= 1
            msg = "engine RPC failed: RESOURCE_EXHAUSTED (max_requests)"
            raise EngineOverloadedError(msg)
        if any(n.startswith("slow") for n in names):
            msg = "engine RPC failed: DEADLINE_EXCEEDED"
            raise EngineTimeoutError(msg)
        return [
            _Result(
                npv=float(i.trade["swap"]["notional"]),
                fair_rate=0.03,
                fixed_leg_flows=[{"amount": 1.0}],
            )
            for i in items
        ]

    def product(self) -> BatchProduct:
        return BatchProduct(
            "swaps_ir",
            self.prepare,
            lambda i, n, r: {"id": i, "name": n, "swap": r},
            self.price,
            lambda pid, as_of, snap, flows: _Req(swap_id=pid, as_of=as_of),
        )


@pytest_asyncio.fixture
async def stack(
    monkeypatch: pytest.MonkeyPatch,
) -> AsyncIterator[dict[str, Any]]:
    ro = create_async_engine(_env("QUANTRA_ORCHESTRATOR_TEST_APP_RO_DSN"))
    rw = create_async_engine(_env("QUANTRA_ORCHESTRATOR_TEST_APP_RW_DSN"))
    admin = create_async_engine(
        _env("QUANTRA_ORCHESTRATOR_TEST_ADMIN_DSN"), isolation_level="AUTOCOMMIT"
    )
    uid = f"runs-it-{uuid.uuid4().hex}"
    raw_key = f"qkk_runs_{secrets.token_urlsafe(20)}"
    async with admin.begin() as conn:
        await conn.execute(
            text(
                "INSERT INTO app.users (uid, email, display_name, tier) "
                "VALUES (:u, :e, 'runs', 'free')"
            ),
            {"u": uid, "e": f"{uid}@example.com"},
        )
        await conn.execute(
            text(
                "INSERT INTO app.api_keys (id, owner_uid, name, key_hash) "
                "VALUES (:id, :u, 'runs', :h)"
            ),
            {"id": str(uuid.uuid4()), "u": uid, "h": hash_api_key(raw_key)},
        )
    settings = OrchestratorSettings(
        env=Environment.DEV, log_level=LogLevel.WARNING, build_sha="runs"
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
        runner_id=f"test-runner-{uid[-6:]}",
        heartbeat_s=0.2,
        flush_every=3,
    )
    transport = ASGITransport(app=app)
    async with AsyncClient(
        transport=transport, base_url="http://testserver", headers={"X-API-Key": raw_key}
    ) as ac:
        try:
            yield {
                "ac": ac,
                "uid": uid,
                "ro": ro,
                "rw": rw,
                "admin": admin,
                "deps": deps,
                "fake": fake,
            }
        finally:
            async with admin.begin() as conn:
                await conn.execute(text("DELETE FROM app.runs WHERE owner_uid = :u"), {"u": uid})
                for table in (
                    "pricing_history",
                    "positions",
                    "books",
                    "market_snapshots",
                    "swaps_ir",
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


async def _book_with_trades(ac: AsyncClient, names: list[str]) -> dict[str, Any]:
    desk = (await ac.post("/v1/books", json={"name": "Desk", "currency": "EUR"})).json()
    sub = (
        await ac.post(
            "/v1/books", json={"name": "Sub", "currency": "EUR", "parent_book_id": desk["id"]}
        )
    ).json()
    trades = []
    for i, name in enumerate(names):
        body = {
            "name": name,
            "request": {
                "pricing": {"curve_set_id": "cs-a" if i % 2 else "cs-b"},
                "notional": 1000.0 + i,
                "currency": "EUR",
            },
        }
        trades.append((await ac.post("/v1/swaps/ir", json=body)).json())
    half = len(trades) // 2
    for book, chunk in ((desk, trades[:half]), (sub, trades[half:])):
        resp = await ac.post(
            f"/v1/books/{book['id']}/positions",
            json={
                "positions": [
                    {"product_kind": "swaps_ir", "trade_id": t["id"], "quantity": 2} for t in chunk
                ]
            },
        )
        assert resp.status_code == 201, resp.text
    snap = await ac.post(
        "/v1/market-snapshots", json={"name": "EOD", "as_of": AS_OF.isoformat(), "scope": "all"}
    )
    assert snap.status_code == 201, snap.text
    return {"desk": desk, "sub": sub, "trades": trades, "snapshot": snap.json()}


async def _drain(deps: RunDeps, *, task_batches: int = 1) -> int:
    """What the runner loop does, until nothing is left: plan, claim, execute, sweep."""

    executed = 0
    while True:
        task = await store.claim_task(deps.rw, deps.runner_id)
        if task is None:
            planned = await store.plan_next_run(
                deps.rw,
                deps.runner_id,
                batch_kinds=("swaps_ir",),
                task_batches=task_batches,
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


async def test_queue_value_results_summary_csv_and_rerun(stack: dict[str, Any]) -> None:  # noqa: PLR0915
    ac: AsyncClient = stack["ac"]
    names = [f"ok-{i}" for i in range(10)]
    names[2] = "bad-1"
    names[7] = "bad-2"
    world = await _book_with_trades(ac, names)
    snap = world["snapshot"]

    created = await ac.post(
        "/v1/runs",
        json={
            "book_id": world["desk"]["id"],
            "market_snapshot_id": snap["id"],
            "config": {"batch_size": 4, "include_flows": True},
        },
    )
    assert created.status_code == 202, created.text
    run = created.json()
    assert run["status"] == "queued"
    assert run["as_of"] == AS_OF.isoformat()
    assert run["progress"]["total"] == 10  # include_sub_books defaults to true
    assert run["config"]["max_concurrency"] == 8
    assert run["manifest"]["market_snapshot"]["content_hash"]
    assert run["manifest"]["book"]["books_in_scope"] == 2

    executed = await _drain(stack["deps"], task_batches=1)
    assert executed == 3  # 10 positions, tasks of 4

    done = (await ac.get(f"/v1/runs/{run['id']}")).json()
    assert done["status"] == "done", done
    assert done["progress"] == {
        "total": 10,
        "done": 10,
        "priced": 8,
        "refused": 2,
        "failed": 0,
        "timed_out": 0,
        "scenarios": 0,
        "scenario_total": 0,
        "scenario_done": 0,
        "overall_total": 10,
        "overall_done": 10,
    }
    assert done["timing"]["finished_at"]
    assert done["timing"]["by_product"]["swaps_ir"]["trades"] == 10
    assert done["manifest"]["batch_products"] == ["swaps_ir"]
    # Two markets (two curve sets), assembled once per task each.
    assert stack["fake"].prepared <= 6

    page = (
        await ac.get(f"/v1/runs/{run['id']}/results", params={"limit": 3, "sort": "name"})
    ).json()
    assert page["page"]["total"] == 10
    assert page["page"]["has_more"] is True
    assert page["totals"] == {"priced": 8, "refused": 2, "failed": 0, "timed_out": 0}
    assert [r["trade_name"] for r in page["items"]] == ["bad-1", "bad-2", "ok-0"]
    seqs = (await ac.get(f"/v1/runs/{run['id']}/results")).json()["items"]
    assert [r["book_name"] for r in seqs] == ["Desk"] * 5 + ["Sub"] * 5  # book order first
    first = page["items"][2]
    assert first["npv"] == 1000.0
    assert first["quantity"] == 2
    assert first["position_npv"] == 2000.0
    assert first["currency"] == "EUR"
    assert first["npv_reporting"] == 2000.0  # EUR book
    assert first["measures"] == {"fair_rate": 0.03}
    assert first["flows"] == {"fixed_leg_flows": [{"amount": 1.0}]}
    assert first["pricing_history_id"]

    refused = (await ac.get(f"/v1/runs/{run['id']}/results", params={"status": "refused"})).json()
    assert {r["trade_name"] for r in refused["items"]} == {"bad-1", "bad-2"}
    assert refused["items"][0]["error"]["code"] == "engine_invalid_request"
    assert {r["batch_size"] for r in refused["items"]} == {1}  # isolated by the split
    assert refused["page"]["total"] == 2
    top = (
        await ac.get(f"/v1/runs/{run['id']}/results", params={"sort": "-npv", "limit": 1})
    ).json()
    assert top["items"][0]["trade_name"] == "ok-9"
    found = (await ac.get(f"/v1/runs/{run['id']}/results", params={"q": "ok-5"})).json()
    assert [r["trade_name"] for r in found["items"]] == ["ok-5"]
    bad_sort = await ac.get(f"/v1/runs/{run['id']}/results", params={"sort": "nope"})
    assert bad_sort.status_code == 422

    summary = (await ac.get(f"/v1/runs/{run['id']}/summary")).json()
    assert summary["counts"] == {"priced": 8, "refused": 2, "failed": 0, "timed_out": 0}
    assert {b["name"] for b in summary["by_book"]} == {"Desk", "Sub"}
    assert summary["by_product"][0]["key"] == "swaps_ir"
    group = summary["errors"][0]
    assert {k: group[k] for k in ("status", "code", "count", "sample_message")} == {
        "status": "refused",
        "code": "engine_invalid_request",
        "count": 2,
        "sample_message": "the engine refused the batch",
    }
    assert group["cause"]["type"] == "engine_refused"
    assert sum(c["count"] for c in group["causes"]) + group["causes_more"] == 2

    exported = await ac.get(f"/v1/runs/{run['id']}/export.csv")
    assert exported.status_code == 200
    assert exported.headers["content-type"].startswith("text/csv")
    rows = list(csv.DictReader(io.StringIO(exported.text)))
    assert len(rows) == 10
    by_name = {r["trade_name"]: r for r in rows}
    assert by_name["ok-0"]["npv"] == "1000.0"
    assert by_name["bad-1"]["error_code"] == "engine_invalid_request"
    assert [r["seq"] for r in rows] == [str(i) for i in range(10)]

    async with stack["ro"].connect() as conn:
        history = (
            await conn.execute(
                text(
                    "SELECT count(*), count(*) FILTER (WHERE response ? 'error') "
                    "FROM app.pricing_history WHERE run_id = CAST(:r AS uuid)"
                ),
                {"r": run["id"]},
            )
        ).one()
    assert tuple(history) == (10, 2)

    listed = (await ac.get("/v1/runs", params={"book_id": world["desk"]["id"]})).json()
    assert [r["id"] for r in listed["items"]] == [run["id"]]
    assert (await ac.get("/v1/runs", params={"status": "failed"})).json()["items"] == []

    # Rerun the refused subset: a new run over the two positions only.
    rerun = await ac.post(f"/v1/runs/{run['id']}:rerun-failed")
    assert rerun.status_code == 202, rerun.text
    again = rerun.json()
    assert again["source_run_id"] == run["id"]
    assert again["progress"]["total"] == 2
    await _drain(stack["deps"])
    again = (await ac.get(f"/v1/runs/{again['id']}")).json()
    assert again["progress"]["refused"] == 2
    assert again["status"] == "done"

    nothing = await ac.post(f"/v1/runs/{run['id']}:cancel")
    assert nothing.status_code == 409
    assert nothing.json()["code"] == "run_not_cancellable"


async def test_value_shortcut_cancel_and_errors(stack: dict[str, Any]) -> None:
    ac: AsyncClient = stack["ac"]
    world = await _book_with_trades(ac, [f"t-{i}" for i in range(6)])

    valued = await ac.post(f"/v1/books/{world['sub']['id']}:value")
    assert valued.status_code == 202, valued.text
    run = valued.json()
    assert run["market_snapshot_id"] == world["snapshot"]["id"]  # latest frozen
    assert run["progress"]["total"] == 3

    cancelled = await ac.post(f"/v1/runs/{run['id']}:cancel")
    assert cancelled.json()["status"] == "cancelled"
    assert await _drain(stack["deps"]) == 0

    # A running run: cancel stops it before its next task.
    second = (
        await ac.post(
            "/v1/runs",
            json={
                "book_id": world["desk"]["id"],
                "market_snapshot_id": world["snapshot"]["id"],
                "config": {"batch_size": 1},
            },
        )
    ).json()
    planned = await store.plan_next_run(
        stack["rw"], "r", batch_kinds=("swaps_ir",), task_batches=1, per_trade_task=1
    )
    assert planned == {"id": second["id"], "total": 6, "tasks": 6}
    task = await store.claim_task(stack["rw"], stack["deps"].runner_id)
    assert task is not None
    await execute_task(stack["deps"], task)
    assert (await ac.post(f"/v1/runs/{second['id']}:cancel")).status_code == 200
    assert await store.claim_task(stack["rw"], "other") is None  # no task of a cancelled run
    for run_id in await store.runs_to_sweep(stack["ro"]):
        await store.maybe_finalize(stack["rw"], run_id)
    final = (await ac.get(f"/v1/runs/{second['id']}")).json()
    assert final["status"] == "cancelled"
    assert final["progress"]["done"] == 1

    ghost = await ac.get(f"/v1/runs/{uuid.uuid4()}")
    assert ghost.status_code == 404
    assert ghost.json()["code"] == "run_not_found"
    no_book = await ac.post(
        "/v1/runs",
        json={"book_id": str(uuid.uuid4()), "market_snapshot_id": final["market_snapshot_id"]},
    )
    assert no_book.json()["code"] == "book_not_found"
    no_snap = await ac.post(
        "/v1/runs", json={"book_id": world["desk"]["id"], "market_snapshot_id": str(uuid.uuid4())}
    )
    assert no_snap.json()["code"] == "market_snapshot_not_found"
    running = await ac.post(f"/v1/runs/{final['id']}:rerun-failed")
    assert running.json()["code"] == "run_nothing_to_rerun"


async def test_stale_task_is_requeued_once_then_failed(stack: dict[str, Any]) -> None:
    ac: AsyncClient = stack["ac"]
    world = await _book_with_trades(ac, [f"s-{i}" for i in range(4)])
    run = (
        await ac.post(
            "/v1/runs",
            json={"book_id": world["desk"]["id"], "market_snapshot_id": world["snapshot"]["id"]},
        )
    ).json()
    await store.plan_next_run(
        stack["rw"], "r", batch_kinds=("swaps_ir",), task_batches=1, per_trade_task=1
    )
    task = await store.claim_task(stack["rw"], "dead-runner")
    assert task is not None
    stale = (
        "UPDATE app.run_tasks SET heartbeat_at = now() - interval '10 minutes' "
        "WHERE id = CAST(:t AS uuid)"
    )
    async with stack["admin"].begin() as conn:
        await conn.execute(text(stale), {"t": task["task_id"]})
    requeued, failed = await store.recover_stale(stack["rw"], 300)
    assert requeued == [task["task_id"]]
    assert failed == []
    # A runner that lost its task cannot heartbeat it any more.
    assert await store.task_heartbeat(stack["rw"], task["task_id"], "dead-runner") is None

    again = await store.claim_task(stack["rw"], "dead-runner-2")
    assert again is not None
    assert again["task_id"] == task["task_id"]
    async with stack["admin"].begin() as conn:
        await conn.execute(text(stale), {"t": task["task_id"]})
    requeued, failed = await store.recover_stale(stack["rw"], 300)
    assert requeued == []
    assert failed == [task["task_id"]]
    for run_id in await store.runs_to_sweep(stack["ro"]):
        await store.maybe_finalize(stack["rw"], run_id)
    final = (await ac.get(f"/v1/runs/{run['id']}")).json()
    assert final["status"] == "failed"
    assert final["error"]["code"] == "run_stale"


async def test_book_eod_flag_round_trip(stack: dict[str, Any]) -> None:
    ac: AsyncClient = stack["ac"]
    book = (await ac.post("/v1/books", json={"name": "EODBook", "currency": "USD"})).json()
    assert book["eod"] is False
    flagged = await ac.patch(f"/v1/books/{book['id']}", json={"eod": True})
    assert flagged.json()["eod"] is True
    null = await ac.patch(f"/v1/books/{book['id']}", json={"eod": None})
    assert null.status_code == 422


async def test_trade_valuations_over_time(stack: dict[str, Any]) -> None:  # noqa: PLR0915
    """``GET /v1/swaps/ir/{id}/valuations``: manual prices and a run's row, by date."""

    ac: AsyncClient = stack["ac"]
    uid: str = stack["uid"]
    world = await _book_with_trades(ac, ["val-0", "val-1"])
    trade = world["trades"][0]
    trade_id = uuid.UUID(trade["id"])

    async def manual(as_of: date, response: dict[str, Any]) -> uuid.UUID:
        hid = await record_pricing_call(
            rw_engine=stack["rw"],
            owner_uid=uid,
            product_kind="swaps_ir",
            product_id=trade_id,
            as_of=as_of,
            request_payload={"swap_id": str(trade_id), "as_of": as_of.isoformat()},
            response_payload=response,
        )
        assert hid is not None
        return hid

    # Two Price clicks on 13 Jan (the second one counts with latest), a refusal
    # on 14 Jan, then a run of the desk on the snapshot (15 Jan).
    await manual(date(2025, 1, 13), {"npv": 90.0, "fair_rate": 0.02, "fixed_leg_flows": []})
    last_13 = await manual(
        date(2025, 1, 13),
        {"npv": 100.0, "extras": {"fair_rate": 0.021}, "leg_npvs": [{"npv": 1.0, "flows": []}]},
    )
    await manual(
        date(2025, 1, 14),
        {"error": {"status_code": 422, "code": "missing_required_fixing", "error": "no fixing"}},
    )
    async with stack["admin"].begin() as conn:
        await conn.execute(
            text(
                "INSERT INTO app.pricing_traces (request_id, owner_uid, ts, service, stage, "
                "level, payload) VALUES ('rid-val-13', :u, now(), 'orchestrator', "
                "'history_write', 'info', CAST(:p AS jsonb))"
            ),
            {"u": uid, "p": json.dumps({"pricing_history_id": str(last_13)})},
        )
    run = (
        await ac.post(
            "/v1/runs",
            json={"book_id": world["desk"]["id"], "market_snapshot_id": world["snapshot"]["id"]},
        )
    ).json()
    await _drain(stack["deps"])

    url = f"/v1/swaps/ir/{trade_id}/valuations"
    try:
        page = (await ac.get(url)).json()
        assert page["page"]["total"] == 4
        assert [r["as_of"] for r in page["items"]] == [
            "2025-01-15",
            "2025-01-14",
            "2025-01-13",
            "2025-01-13",
        ]
        ran, refused, last, first = page["items"]
        assert ran["source"] == "run"
        assert ran["run_id"] == run["id"]
        assert ran["run_status"] == "done"
        assert ran["book_name"] == "Desk"
        assert ran["snapshot_name"] == "EOD"
        assert ran["npv"] == 1000.0
        assert ran["status"] == "priced"
        assert ran["measures"] == {"fair_rate": 0.03}  # flows left out
        assert ran["previous_as_of"] == "2025-01-13"
        assert ran["change"] == 900.0  # vs the last priced row of 13 Jan
        assert ran["engine_version"]
        assert ran["market_snapshot_id"] == world["snapshot"]["id"]
        assert refused["status"] == "refused"
        assert refused["npv"] is None
        assert refused["error"]["code"] == "missing_required_fixing"
        assert refused["error"]["message"] == "no fixing"
        assert last["npv"] == 100.0
        assert last["source"] == "manual"
        assert last["measures"] == {"extras": {"fair_rate": 0.021}, "leg_npvs": [{"npv": 1.0}]}
        assert last["request_id"] == "rid-val-13"
        assert last["trade_version"] == 1
        assert last["priced_trade_id"] == str(trade_id)
        assert first["npv"] == 90.0
        assert first["request_id"] is None
        assert page["summary"] == {
            "count": 4,
            "priced": 3,
            "refused": 1,
            "failed": 0,
            "first_as_of": "2025-01-13",
            "last_as_of": "2025-01-15",
            "last_npv": 1000.0,
            "last_npv_as_of": "2025-01-15",
            "last_currency": "EUR",
            "previous_as_of": "2025-01-13",
            "previous_npv": 100.0,
            "change": 900.0,
        }

        latest = (await ac.get(url, params={"latest": 1, "sort": "as_of"})).json()
        assert [r["npv"] for r in latest["items"]] == [100.0, None, 1000.0]
        assert latest["summary"]["count"] == 3

        runs_only = (await ac.get(url, params={"source": "run"})).json()
        assert [r["source"] for r in runs_only["items"]] == ["run"]
        assert runs_only["summary"]["previous_npv"] is None
        manual_only = (await ac.get(url, params={"source": "manual", "to": "2025-01-13"})).json()
        assert [r["npv"] for r in manual_only["items"]] == [100.0, 90.0]
        assert manual_only["summary"]["change"] is None  # one as_of only
        paged = (await ac.get(url, params={"limit": 1, "offset": 1, "sort": "-npv"})).json()
        assert [r["npv"] for r in paged["items"]] == [100.0]
        assert paged["page"]["has_more"] is True

        # A portal save (record row pointing at the priced row) lists the same rows.
        record = (
            await ac.post(
                "/v1/swaps/ir",
                json={
                    "name": "route-key-val",
                    "request": {"__wrapper__": True, "appId": str(trade_id), "name": "Saved"},
                },
            )
        ).json()
        via_record = (await ac.get(f"/v1/swaps/ir/{record['id']}/valuations")).json()
        assert [r["history_id"] for r in via_record["items"]] == [
            r["history_id"] for r in page["items"]
        ]
        other = (await ac.get(f"/v1/swaps/ir/{world['trades'][1]['id']}/valuations")).json()
        assert [r["source"] for r in other["items"]] == ["run"]

        missing = await ac.get(f"/v1/swaps/ir/{uuid.uuid4()}/valuations")
        assert missing.status_code == 404
        assert missing.json()["code"] == "trade_not_found"
        wrong_kind = await ac.get(f"/v1/cds/{trade_id}/valuations")
        assert wrong_kind.status_code == 404
        bad_sort = await ac.get(url, params={"sort": "nope"})
        assert bad_sort.status_code == 422
        bad_range = await ac.get(url, params={"from": "2025-01-15", "to": "2025-01-13"})
        assert bad_range.status_code == 422
    finally:
        async with stack["admin"].begin() as conn:
            await conn.execute(
                text("DELETE FROM app.pricing_traces WHERE owner_uid = :u"), {"u": uid}
            )


async def test_busy_engine_is_back_pressure_and_a_timeout_its_own_status(
    stack: dict[str, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    ac: AsyncClient = stack["ac"]
    monkeypatch.setattr(executor_mod, "_BACKPRESSURE_BASE_S", 0.001)
    world = await _book_with_trades(ac, ["busy-0", "busy-1", "slow-0", "ok-0"])
    stack["fake"].busy_left = 3  # the engine refuses three times, then answers
    run = (
        await ac.post(
            "/v1/runs",
            json={
                "book_id": world["desk"]["id"],
                "market_snapshot_id": world["snapshot"]["id"],
                "config": {"batch_size": 2},
            },
        )
    ).json()
    await _drain(stack["deps"], task_batches=4)
    done = (await ac.get(f"/v1/runs/{run['id']}")).json()
    assert done["status"] == "done", done
    # Back-pressure re-queued the busy batch: its trades priced, not failed.
    assert done["progress"] == {
        "total": 4,
        "done": 4,
        "priced": 2,
        "refused": 0,
        "failed": 0,
        "timed_out": 2,  # the slow trade's batch (2 trades), not split, not retried
        "scenarios": 0,
        "scenario_total": 0,
        "scenario_done": 0,
        "overall_total": 4,
        "overall_done": 4,
    }
    assert done["timing"]["by_product"]["swaps_ir"]["backpressure"] == 3
    assert done["timing"]["by_product"]["swaps_ir"]["splits"] == 0
    timed = (await ac.get(f"/v1/runs/{run['id']}/results", params={"status": "timed_out"})).json()
    assert {r["error"]["code"] for r in timed["items"]} == {"engine_timeout"}
    assert timed["totals"]["timed_out"] == 2
    summary = (await ac.get(f"/v1/runs/{run['id']}/summary")).json()
    assert summary["counts"]["timed_out"] == 2
