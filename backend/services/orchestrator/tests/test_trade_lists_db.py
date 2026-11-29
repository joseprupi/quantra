"""Trade lists at scale against a real Postgres (``orchestrator_db`` lane, app head 0025).

Same environment as ``test_portfolio_db_integration.py``. Covers the summary
the database keeps on the product tables (trigger), portal saves (record +
priced row: listed flag, summary copied from the priced row), the list
filters / sorts / totals, ``/v1/trades/search`` (incl. lookup by id and by
priced-row id), book positions filters and ``bulk_insert_in``.
"""

from __future__ import annotations

import os
import secrets
import uuid
from collections.abc import AsyncIterator
from typing import Any

import pytest
import pytest_asyncio
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncEngine, create_async_engine

from quantra_common.settings import Environment, LogLevel
from quantra_orchestrator.app import create_app
from quantra_orchestrator.auth.api_keys import SqlApiKeyLookup, hash_api_key
from quantra_orchestrator.data.repository import CrudRepository
from quantra_orchestrator.data.specs import SWAPS_IR_SPEC
from quantra_orchestrator.settings import OrchestratorSettings

pytestmark = pytest.mark.orchestrator_db

_TABLES = (
    "positions",
    "books",
    "swaps_ir",
    "bonds_fixed",
    "fx_forwards",
    "indices",
    "entity_versions",
    "api_keys",
)


def _env(name: str) -> str:
    value = os.environ.get(name)
    if not value:
        pytest.skip(f"Set {name} to run the trade-list DB integration tests.")
    return value


@pytest_asyncio.fixture
async def ctx() -> AsyncIterator[tuple[AsyncClient, str, AsyncEngine]]:
    ro = create_async_engine(_env("QUANTRA_ORCHESTRATOR_TEST_APP_RO_DSN"))
    rw = create_async_engine(_env("QUANTRA_ORCHESTRATOR_TEST_APP_RW_DSN"))
    admin = create_async_engine(
        _env("QUANTRA_ORCHESTRATOR_TEST_ADMIN_DSN"), isolation_level="AUTOCOMMIT"
    )
    uid = f"tl-it-{uuid.uuid4().hex}"
    raw_key = f"qkk_tl_{secrets.token_urlsafe(20)}"
    async with admin.begin() as conn:
        await conn.execute(
            text(
                "INSERT INTO app.users (uid, email, display_name, tier) "
                "VALUES (:u, :e, 't', 'free')"
            ),
            {"u": uid, "e": f"{uid}@example.com"},
        )
        await conn.execute(
            text(
                "INSERT INTO app.api_keys (id, owner_uid, name, key_hash) VALUES (:id, :u, 't', :h)"
            ),
            {"id": str(uuid.uuid4()), "u": uid, "h": hash_api_key(raw_key)},
        )
    settings = OrchestratorSettings(env=Environment.DEV, log_level=LogLevel.WARNING, build_sha="tl")
    app: FastAPI = create_app(
        settings, api_key_lookup=SqlApiKeyLookup(ro), app_rw_engine=rw, app_ro_engine=ro
    )
    try:
        async with AsyncClient(
            transport=ASGITransport(app=app),
            base_url="http://testserver",
            headers={"X-API-Key": raw_key},
        ) as ac:
            yield ac, uid, rw
    finally:
        async with admin.begin() as conn:
            for table in _TABLES:
                await conn.execute(
                    text(f"DELETE FROM app.{table} WHERE owner_uid = :u"),  # noqa: S608
                    {"u": uid},
                )
            await conn.execute(text("DELETE FROM app.users WHERE uid = :u"), {"u": uid})
        for engine in (ro, rw, admin):
            await engine.dispose()


def _swap(n: int, *, maturity: str, index_id: str, side: str = "Payer") -> dict[str, Any]:
    return {
        "name": f"swap {n:03d}",
        "request": {
            "notional": 1_000_000.0 * n,
            "fixed_rate": 0.025,
            "swap_type": side,
            "effective_date": "2025-01-22",
            "termination_date": maturity,
            "pricing": {"index_id": index_id},
        },
        "trade_info": {
            "trade_ref": f"IRS-2025-{n:06d}",
            "counterparty": "Kestrel Markets" if n % 2 else "Juniper Life",
            "trade_date": "2025-01-20",
        },
    }


async def _index(ac: AsyncClient, name: str, currency: str) -> str:
    resp = await ac.post(
        "/v1/indices",
        json={
            "name": name,
            "kind": "IBOR",
            "currency": currency,
            "calendar": "TARGET",
            "day_counter": "Actual360",
            "body": {"local_id": name},
        },
    )
    assert resp.status_code == 201, resp.text
    return str(resp.json()["id"])


async def test_summary_filters_sorts_and_totals(  # noqa: PLR0915 -- one scenario
    ctx: tuple[AsyncClient, str, AsyncEngine],
) -> None:
    ac, _uid, _rw = ctx
    eur = await _index(ac, "EURIBOR_6M", "EUR")
    usd = await _index(ac, "USD_LIBOR_3M", "USD")
    ids = []
    for n in range(1, 8):
        body = _swap(n, maturity=f"{2026 + n}-01-22", index_id=eur if n <= 4 else usd)
        resp = await ac.post("/v1/swaps/ir", json=body)
        assert resp.status_code == 201, resp.text
        ids.append(resp.json()["id"])
    row = (await ac.get(f"/v1/swaps/ir/{ids[0]}")).json()
    assert row["currency"] == "EUR"
    assert row["notional"] == 1_000_000.0
    assert row["start"] == "2025-01-22"
    assert row["maturity"] == "2027-01-22"
    assert row["trade_ref"] == "IRS-2025-000001"
    assert row["summary_line"] == "Payer 2.5% vs EURIBOR_6M"
    assert row["trade_info"]["counterparty"] == "Kestrel Markets"
    # The audit snapshot holds trade_info but not the computed summary.
    version = (await ac.get(f"/v1/swaps/ir/{ids[0]}/versions/1")).json()["payload"]
    assert "trade_info" in version
    assert "currency" not in version

    page = (await ac.get("/v1/swaps/ir?fields=summary&limit=2&sort=-maturity")).json()
    assert page["page"] == {
        "limit": 2,
        "offset": 0,
        "has_more": True,
        "total": 7,
        "total_exact": True,
    }
    assert [i["maturity"] for i in page["items"]] == ["2033-01-22", "2032-01-22"]
    assert page["items"][0]["request"] == {}
    assert page["items"][0]["books"] == []

    usd_rows = (await ac.get("/v1/swaps/ir?currency=usd&sort=notional")).json()
    assert usd_rows["page"]["total"] == 3
    assert [i["notional"] for i in usd_rows["items"]] == [5e6, 6e6, 7e6]
    kestrel = (await ac.get("/v1/swaps/ir?q=KESTREL")).json()
    assert kestrel["page"]["total"] == 4
    by_ref = (await ac.get("/v1/swaps/ir?q=irs-2025-000003")).json()
    assert [i["id"] for i in by_ref["items"]] == [ids[2]]
    by_id = (await ac.get(f"/v1/swaps/ir?q={ids[5]}")).json()
    assert [i["id"] for i in by_id["items"]] == [ids[5]]
    window = (
        await ac.get("/v1/swaps/ir?maturity_from=2028-01-01&maturity_to=2030-12-31&sort=maturity")
    ).json()
    assert [i["maturity"][:4] for i in window["items"]] == ["2028", "2029", "2030"]
    # Wildcards in q are literal ("2.5%" is in the summary line, "5%v" nowhere).
    assert (await ac.get("/v1/swaps/ir?q=2.5%25")).json()["page"]["total"] == 7
    assert (await ac.get("/v1/swaps/ir?q=5%25v")).json()["page"]["total"] == 0
    bad = await ac.get("/v1/swaps/ir?sort=rate")
    assert bad.status_code == 422

    # Books: filter by book and sub-books; positions carry the trade summary.
    desk = (await ac.post("/v1/books", json={"name": "Desk", "currency": "EUR"})).json()
    sub = (
        await ac.post(
            "/v1/books", json={"name": "Sub", "currency": "EUR", "parent_book_id": desk["id"]}
        )
    ).json()
    added = await ac.post(
        f"/v1/books/{sub['id']}/positions",
        json={"positions": [{"product_kind": "swaps_ir", "trade_id": i} for i in ids[:5]]},
    )
    assert added.status_code == 201, added.text
    direct = (await ac.get(f"/v1/swaps/ir?book_id={desk['id']}")).json()
    assert direct["page"]["total"] == 0
    nested = (await ac.get(f"/v1/swaps/ir?book_id={desk['id']}&include_sub_books=true")).json()
    assert nested["page"]["total"] == 5
    assert nested["items"][0]["books"][0]["name"] == "Sub"
    assert nested["items"][0]["book_ids"] == [sub["id"]]
    missing = await ac.get(f"/v1/swaps/ir?book_id={uuid.uuid4()}")
    assert missing.status_code == 404
    assert missing.json()["code"] == "book_not_found"

    pos = (
        await ac.get(f"/v1/books/{desk['id']}/positions?include_sub_books=true&currency=USD")
    ).json()
    assert pos["page"]["total"] == 1
    assert pos["items"][0]["trade"]["currency"] == "USD"
    assert pos["items"][0]["trade_name"] == "swap 005"
    pos_q = (
        await ac.get(f"/v1/books/{sub['id']}/positions?q=juniper&sort=-notional&limit=1")
    ).json()
    assert pos_q["page"]["total"] == 2
    assert pos_q["items"][0]["trade"]["notional"] == 4e6

    search = (await ac.get("/v1/trades/search?q=kestrel&product_kind=swaps_ir")).json()
    assert search["page"]["total"] == 4
    assert {i["product_kind"] for i in search["items"]} == {"swaps_ir"}
    pick = (await ac.get(f"/v1/trades/search?not_in_book_id={sub['id']}")).json()
    assert {i["id"] for i in pick["items"]} == set(ids[5:])


async def test_portal_save_is_listed_through_its_record(
    ctx: tuple[AsyncClient, str, AsyncEngine],
) -> None:
    ac, uid, _rw = ctx
    eur = await _index(ac, "EURIBOR_6M", "EUR")
    priced = (
        await ac.post("/v1/swaps/ir", json=_swap(1, maturity="2030-01-22", index_id=eur))
    ).json()
    record = await ac.post(
        "/v1/swaps/ir",
        json={
            "name": "local-1",
            "request": {"__wrapper__": True, "name": "My swap", "appId": priced["id"]},
            "trade_info": {"external_id": "FO-1"},
        },
    )
    assert record.status_code == 201, record.text
    rec = record.json()
    assert rec["display_name"] == "My swap"
    assert rec["maturity"] == "2030-01-22"
    assert rec["external_id"] == "FO-1"
    assert rec["trade_ref"] == "IRS-2025-000001"

    listed = (await ac.get("/v1/swaps/ir")).json()
    assert [i["id"] for i in listed["items"]] == [rec["id"]]
    assert listed["page"]["total"] == 1
    both = (await ac.get("/v1/swaps/ir?include_graph_rows=true")).json()
    assert both["page"]["total"] == 2
    found = (await ac.get(f"/v1/trades/search?q={priced['id']}")).json()
    assert [i["id"] for i in found["items"]] == [rec["id"]]

    # A change to the priced row reaches the record without touching its updated_at.
    request = {**priced["request"], "termination_date": "2031-01-22"}
    await ac.patch(f"/v1/swaps/ir/{priced['id']}", json={"request": request})
    again = (await ac.get(f"/v1/swaps/ir/{rec['id']}")).json()
    assert again["maturity"] == "2031-01-22"
    assert again["updated_at"] == rec["updated_at"]

    # Deleting the record (cascades to the priced row) and restoring it.
    assert (await ac.delete(f"/v1/swaps/ir/{rec['id']}")).status_code == 204
    gone = (await ac.get("/v1/swaps/ir?deleted=only")).json()
    assert [i["id"] for i in gone["items"]] == [rec["id"]]
    assert (await ac.post(f"/v1/swaps/ir/{rec['id']}:restore")).status_code == 200
    assert [i["id"] for i in (await ac.get("/v1/swaps/ir")).json()["items"]] == [rec["id"]]
    assert uid


async def test_bulk_insert_in_writes_rows_and_versions(
    ctx: tuple[AsyncClient, str, AsyncEngine],
) -> None:
    ac, uid, rw = ctx
    repo = CrudRepository(SWAPS_IR_SPEC, rw_engine=rw)
    values = [_swap(n, maturity="2030-01-22", index_id="EURIBOR_6M") for n in range(1, 4)]
    async with rw.begin() as conn:
        ids = await repo.bulk_insert_in(conn, owner_uid=uid, values_list=values, change_reason="b")
    assert len(ids) == 3
    rows = (await ac.get("/v1/swaps/ir?sort=trade_ref")).json()["items"]
    assert [r["id"] for r in rows] == ids
    assert all(r["version"] == 1 for r in rows)
    versions = (await ac.get(f"/v1/swaps/ir/{ids[0]}/versions")).json()["items"]
    assert versions[0]["change_reason"] == "b"
