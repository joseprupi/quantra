"""Books, positions and market snapshots against a real Postgres (``orchestrator_db`` lane).

Same environment as ``test_data_db_integration.py``:
``QUANTRA_ORCHESTRATOR_TEST_APP_RO_DSN``, ``QUANTRA_ORCHESTRATOR_TEST_APP_RW_DSN``,
``QUANTRA_ORCHESTRATOR_TEST_ADMIN_DSN`` (schema at app head 0024). The engine and
the market-data service are not needed: quote resolution is a fake client, and
the pinned reads are checked at the SQL level (the same connection wrapper the
pricing routes get).
"""

from __future__ import annotations

import os
import secrets
import uuid
from collections.abc import AsyncIterator
from datetime import date, timedelta
from typing import Any

import pytest
import pytest_asyncio
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncEngine, create_async_engine

from quantra_common.settings import Environment, LogLevel
from quantra_common.types.market_data import ResolvedQuote, SeriesPoint
from quantra_orchestrator.app import create_app
from quantra_orchestrator.auth.api_keys import SqlApiKeyLookup, hash_api_key
from quantra_orchestrator.md import get_md_client
from quantra_orchestrator.portfolio import context
from quantra_orchestrator.portfolio.errors import SnapshotMissingItemError
from quantra_orchestrator.portfolio.pinning import (
    PinnedEngine,
    load_market_pin,
    load_snapshot_fixings,
)
from quantra_orchestrator.pricing.history import record_pricing_call
from quantra_orchestrator.settings import OrchestratorSettings

pytestmark = pytest.mark.orchestrator_db

AS_OF = date(2025, 1, 15)


def _env(name: str) -> str:
    value = os.environ.get(name)
    if not value:
        pytest.skip(f"Set {name} to run the portfolio DB integration tests.")
    return value


@pytest_asyncio.fixture
async def engines() -> AsyncIterator[tuple[AsyncEngine, AsyncEngine, AsyncEngine]]:
    ro = create_async_engine(_env("QUANTRA_ORCHESTRATOR_TEST_APP_RO_DSN"))
    rw = create_async_engine(_env("QUANTRA_ORCHESTRATOR_TEST_APP_RW_DSN"))
    admin = create_async_engine(
        _env("QUANTRA_ORCHESTRATOR_TEST_ADMIN_DSN"), isolation_level="AUTOCOMMIT"
    )
    try:
        yield ro, rw, admin
    finally:
        for engine in (ro, rw, admin):
            await engine.dispose()


class _FakeMd:
    def __init__(self) -> None:
        self.value = 0.031
        self.fixing = 0.0291

    async def series_points(self, canonical_id: str, start: date, end: date) -> list[SeriesPoint]:
        if canonical_id != "PF1.TEST.FIX":
            return []
        days = [AS_OF - timedelta(days=n) for n in (6, 2, 1)]  # Thu 9, Mon 13, Tue 14 Jan
        return [
            SeriesPoint(canonical_id=canonical_id, as_of=d, value=self.fixing, units="percent")
            for d in days
            if start <= d <= end
        ]

    async def resolve_quotes(self, ids: list[str], as_of: Any, **_: Any) -> list[ResolvedQuote]:
        return [
            ResolvedQuote(canonical_id=i, found=True, value=self.value, source="test-feed")
            if i == "PF1.TEST.Q"
            else ResolvedQuote(canonical_id=i, found=False)
            for i in ids
        ]


@pytest_asyncio.fixture
async def client(
    engines: tuple[AsyncEngine, AsyncEngine, AsyncEngine],
) -> AsyncIterator[tuple[AsyncClient, str, _FakeMd]]:
    ro, rw, admin = engines
    uid = f"pf1-it-{uuid.uuid4().hex}"
    raw_key = f"qkk_pf1_{secrets.token_urlsafe(20)}"
    async with admin.begin() as conn:
        await conn.execute(
            text(
                "INSERT INTO app.users (uid, email, display_name, tier) "
                "VALUES (:u, :e, 'pf1', 'free')"
            ),
            {"u": uid, "e": f"{uid}@example.com"},
        )
        await conn.execute(
            text(
                "INSERT INTO app.api_keys (id, owner_uid, name, key_hash) "
                "VALUES (:id, :u, 'pf1', :h)"
            ),
            {"id": str(uuid.uuid4()), "u": uid, "h": hash_api_key(raw_key)},
        )
    settings = OrchestratorSettings(
        env=Environment.DEV, log_level=LogLevel.WARNING, build_sha="pf1"
    )
    app: FastAPI = create_app(
        settings, api_key_lookup=SqlApiKeyLookup(ro), app_rw_engine=rw, app_ro_engine=ro
    )
    md = _FakeMd()
    app.dependency_overrides[get_md_client] = lambda: md
    transport = ASGITransport(app=app)
    async with AsyncClient(
        transport=transport, base_url="http://testserver", headers={"X-API-Key": raw_key}
    ) as ac:
        try:
            yield ac, uid, md
        finally:
            async with admin.begin() as conn:
                await conn.execute(text("DELETE FROM app.runs WHERE owner_uid = :u"), {"u": uid})
                for table in (
                    "pricing_history",
                    "positions",
                    "books",
                    "market_snapshots",
                    "swaps_ir",
                    "curve_sets",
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


def _curve(name: str, rate: float) -> dict[str, Any]:
    return {
        "name": name,
        "currency": "EUR",
        "day_counter": "Actual365Fixed",
        "helper_kind": "ZeroRatePoint",
        "reference_date": AS_OF.isoformat(),
        "points": [
            {"date": "2026-01-15", "rate": rate},
            {"date": "2030-01-15", "quote_id": "PF1.TEST.Q"},
        ],
        "body": {},
    }


async def test_books_tree_cycle_and_cascade(client: tuple[AsyncClient, str, _FakeMd]) -> None:
    ac, _uid, _md = client
    desk = (await ac.post("/v1/books", json={"name": "Desk", "currency": "eur"})).json()
    assert desk["currency"] == "EUR"
    assert desk["version"] == 1
    sub = await ac.post(
        "/v1/books", json={"name": "Sub", "currency": "EUR", "parent_book_id": desk["id"]}
    )
    assert sub.status_code == 201, sub.text
    sub_id = sub.json()["id"]
    leaf = (
        await ac.post(
            "/v1/books", json={"name": "Leaf", "currency": "EUR", "parent_book_id": sub_id}
        )
    ).json()

    cycle = await ac.patch(f"/v1/books/{desk['id']}", json={"parent_book_id": leaf["id"]})
    assert cycle.status_code == 422
    assert cycle.json()["code"] == "book_cycle"
    self_parent = await ac.patch(f"/v1/books/{desk['id']}", json={"parent_book_id": desk["id"]})
    assert self_parent.json()["code"] == "book_cycle"
    ghost = await ac.post(
        "/v1/books", json={"name": "X", "currency": "EUR", "parent_book_id": str(uuid.uuid4())}
    )
    assert ghost.status_code == 422
    assert ghost.json()["code"] == "parent_book_not_found"

    trade = (await ac.post("/v1/swaps/ir", json={"name": "T1", "request": {}})).json()
    add = await ac.post(
        f"/v1/books/{leaf['id']}/positions",
        json={"positions": [{"product_kind": "swaps_ir", "trade_id": trade["id"], "quantity": -2}]},
    )
    assert add.status_code == 201, add.text
    position = add.json()["items"][0]
    assert position["quantity"] == -2
    assert position["trade_name"] == "T1"
    assert position["book_name"] == "Leaf"

    again = await ac.post(
        f"/v1/books/{leaf['id']}/positions",
        json={"positions": [{"product_kind": "swaps_ir", "trade_id": trade["id"]}]},
    )
    assert again.status_code == 409
    assert again.json()["code"] == "position_exists"
    missing = await ac.post(
        f"/v1/books/{leaf['id']}/positions",
        json={"positions": [{"product_kind": "cds", "trade_id": trade["id"]}]},
    )
    assert missing.status_code == 404
    assert missing.json()["code"] == "trade_not_found"

    held = (await ac.get(f"/v1/swaps/ir/{trade['id']}/positions")).json()["items"]
    assert [p["id"] for p in held] == [position["id"]]
    deps = (await ac.get(f"/v1/swaps/ir/{trade['id']}/dependents")).json()["items"]
    assert {"entity": "position", "id": position["id"]}.items() <= deps[0].items()

    tree = (await ac.get("/v1/books", params={"tree": "true"})).json()["items"]
    assert [b["name"] for b in tree] == ["Desk"]
    assert tree[0]["children"][0]["children"][0]["position_count"] == 1

    refused = await ac.delete(f"/v1/books/{desk['id']}")
    assert refused.status_code == 409
    assert refused.json()["code"] == "book_not_empty"
    assert (await ac.delete(f"/v1/books/{desk['id']}?cascade=true")).status_code == 204
    assert (await ac.get(f"/v1/positions/{position['id']}")).status_code == 404
    assert (await ac.get(f"/v1/books/{leaf['id']}")).status_code == 404
    versions = (await ac.get(f"/v1/positions/{position['id']}/versions")).json()["items"]
    assert [v["change_type"] for v in versions] == ["delete", "create"]


async def test_position_names_a_portal_saved_trade_by_its_display_name(
    client: tuple[AsyncClient, str, _FakeMd],
) -> None:
    """A portal "Save" wrapper row keeps its local id in ``name``.

    The position names it by ``request.name``, as the product list does.
    """
    ac, _, _ = client
    book = (await ac.post("/v1/books", json={"name": "Names", "currency": "EUR"})).json()
    wrapper = (
        await ac.post(
            "/v1/swaps/ir",
            json={"name": "local-id-1", "request": {"__wrapper__": True, "name": "EUR 5Y payer"}},
        )
    ).json()
    plain = (
        await ac.post("/v1/swaps/ir", json={"name": "Plain", "request": {"name": "ignored"}})
    ).json()
    add = await ac.post(
        f"/v1/books/{book['id']}/positions",
        json={
            "positions": [
                {"product_kind": "swaps_ir", "trade_id": wrapper["id"]},
                {"product_kind": "swaps_ir", "trade_id": plain["id"]},
            ]
        },
    )
    assert add.status_code == 201, add.text
    names = {p["trade_id"]: p["trade_name"] for p in add.json()["items"]}
    assert names == {wrapper["id"]: "EUR 5Y payer", plain["id"]: "Plain"}


async def test_snapshot_pins_versions_and_quotes(  # noqa: PLR0915 -- one end-to-end story
    client: tuple[AsyncClient, str, _FakeMd],
    engines: tuple[AsyncEngine, AsyncEngine, AsyncEngine],
) -> None:
    ac, uid, md = client
    ro, rw, _admin = engines
    curve = (await ac.post("/v1/curves", json=_curve("Pinned", 0.02))).json()
    curve_set = await ac.post(
        "/v1/curve-sets",
        json={
            "name": "Set",
            "currency": "EUR",
            "body": {"curve_refs": [{"curve_id": curve["id"], "role": "discount"}]},
        },
    )
    assert curve_set.status_code == 201, curve_set.text

    created = await ac.post(
        "/v1/market-snapshots",
        json={
            "name": "S1",
            "as_of": AS_OF.isoformat(),
            "items": [{"kind": "curve_set", "id": curve_set.json()["id"]}],
        },
    )
    assert created.status_code == 201, created.text
    snap = created.json()
    assert snap["status"] == "frozen"
    assert snap["frozen_at"]
    # The curve set's curve came along (referenced by id).
    assert {(i["kind"], i["id"]) for i in snap["items"]} == {
        ("curve_set", curve_set.json()["id"]),
        ("curve", curve["id"]),
    }
    assert snap["quotes"] == [
        {"canonical_id": "PF1.TEST.Q", "as_of": "2025-01-15", "value": 0.031, "source": "test-feed"}
    ]
    assert snap["item_count"] == 2
    assert snap["quote_count"] == 1

    listed = (await ac.get("/v1/market-snapshots", params={"as_of": "2025-01-15"})).json()
    assert listed["items"][0]["items"] is None
    assert listed["items"][0]["quote_count"] == 1
    page = (await ac.get(f"/v1/market-snapshots/{snap['id']}/quotes", params={"q": "test"})).json()
    assert len(page["items"]) == 1
    frozen_patch = await ac.patch(
        f"/v1/market-snapshots/{snap['id']}", json={"as_of": "2025-01-16"}
    )
    assert frozen_patch.status_code == 422
    renamed = await ac.patch(f"/v1/market-snapshots/{snap['id']}", json={"note": "checked"})
    assert renamed.json()["note"] == "checked"
    assert renamed.json()["version"] == 2

    # The curve moves after the snapshot; the pinned read does not.
    await ac.patch(f"/v1/curves/{curve['id']}", json={"points": _curve("Pinned", 0.09)["points"]})
    pin = await load_market_pin(ro_engine=ro, owner_uid=uid, snapshot_id=snap["id"])
    pinned = PinnedEngine(ro, pin)
    sql = text(
        "SELECT id::text AS id, name, points, reference_date FROM app.curves "
        "WHERE id = :curve_id AND owner_uid = :owner_uid AND deleted_at IS NULL"
    )
    async with pinned.connect() as conn:
        row = (
            (await conn.execute(sql, {"curve_id": curve["id"], "owner_uid": uid}))
            .mappings()
            .one_or_none()
        )
    assert row["points"][0]["rate"] == 0.02
    assert row["reference_date"] == AS_OF
    async with ro.connect() as conn:
        live = (
            (await conn.execute(sql, {"curve_id": curve["id"], "owner_uid": uid})).mappings().one()
        )
    assert live["points"][0]["rate"] == 0.09

    other = (await ac.post("/v1/curves", json=_curve("Not pinned", 0.02))).json()
    async with pinned.connect() as conn:
        with pytest.raises(SnapshotMissingItemError) as caught:
            await conn.execute(sql, {"curve_id": other["id"], "owner_uid": uid})
    assert caught.value.details is not None
    assert caught.value.details[0]["name"] == "Not pinned"

    # Deleted after the snapshot: still readable through it.
    await ac.delete(f"/v1/curves/{curve['id']}")
    async with pinned.connect() as conn:
        gone = (await conn.execute(sql, {"curve_id": curve["id"], "owner_uid": uid})).mappings()
        assert gone.one_or_none() is not None

    # Refreeze re-resolves the quotes at the same date.
    md.value = 0.032
    refrozen = (await ac.post(f"/v1/market-snapshots/{snap['id']}:refreeze")).json()
    assert refrozen["quotes"][0]["value"] == 0.032
    assert refrozen["version"] == 3

    # History rows carry the snapshot id of the pricing request.
    token = context.PIN.set(pin)
    try:
        history_id = await record_pricing_call(
            rw_engine=rw,
            owner_uid=uid,
            product_kind="swaps_ir",
            product_id=None,
            as_of=AS_OF,
            request_payload={"market_snapshot_id": snap["id"]},
            response_payload={"npv": 1.0},
        )
    finally:
        context.PIN.reset(token)
    got = (await ac.get(f"/v1/pricing-history/{history_id}")).json()
    assert got["market_snapshot_id"] == snap["id"]


async def test_pricing_route_refusals(client: tuple[AsyncClient, str, _FakeMd]) -> None:
    ac, _uid, _md = client
    snap = (
        await ac.post(
            "/v1/market-snapshots",
            json={"name": "S2", "as_of": AS_OF.isoformat(), "scope": "all"},
        )
    ).json()
    body = {"swap_id": str(uuid.uuid4()), "as_of": "2025-01-16", "market_snapshot_id": snap["id"]}
    wrong_day = await ac.post("/v1/price/swap/ir", json=body)
    assert wrong_day.status_code == 422
    assert wrong_day.json()["code"] == "pricing_as_of_mismatch"
    both = await ac.post(
        "/v1/price/swap/ir", json={**body, "as_of": "2025-01-15", "snapshot_id": str(uuid.uuid4())}
    )
    assert both.json()["code"] == "market_snapshot_conflict"
    unknown = await ac.post(
        "/v1/price/swap/ir", json={**body, "market_snapshot_id": str(uuid.uuid4())}
    )
    assert unknown.status_code == 404
    assert unknown.json()["code"] == "market_snapshot_not_found"
    duplicate_eod = await ac.post(
        "/v1/market-snapshots",
        json={"name": "E1", "as_of": "2025-01-15", "scope": "all", "source": "auto_eod"},
    )
    assert duplicate_eod.status_code == 201
    second = await ac.post(
        "/v1/market-snapshots",
        json={"name": "E1", "as_of": "2025-01-15", "scope": "all", "source": "auto_eod"},
    )
    assert second.status_code == 409  # names stay unique
    # A second end-of-day snapshot of the date (the job's "EOD <date> #2").
    rebuilt = await ac.post(
        "/v1/market-snapshots",
        json={"name": "E1 #2", "as_of": "2025-01-15", "scope": "all", "source": "auto_eod"},
    )
    assert rebuilt.status_code == 201, rebuilt.text


async def test_snapshot_freezes_the_fixings_series_of_its_indices(
    client: tuple[AsyncClient, str, _FakeMd],
    engines: tuple[AsyncEngine, AsyncEngine, AsyncEngine],
) -> None:
    ac, uid, md = client
    ro, _rw, _admin = engines
    created = await ac.post(
        "/v1/indices",
        json={
            "name": "PF1 SOFR",
            "kind": "Overnight",
            "currency": "USD",
            "calendar": "UnitedStatesGovernmentBond",
            "day_counter": "Actual360",
            "body": {"fixing_days": 0, "fixings_source": {"quote_id": "PF1.TEST.FIX"}},
        },
    )
    assert created.status_code == 201, created.text
    bad = await ac.post(
        "/v1/indices",
        json={"name": "PF1 bad", "kind": "Overnight", "body": {"fixings_source": {"unit": "x"}}},
    )
    assert bad.status_code == 422
    assert bad.json()["code"] == "fixings_source_invalid"

    snap = await ac.post(
        "/v1/market-snapshots",
        json={"name": "PF1 fixings", "as_of": AS_OF.isoformat(), "scope": "all"},
    )
    assert snap.status_code == 201, snap.text
    body = snap.json()
    assert body["fixing_count"] == 3
    assert body["fixing_series"] == [
        {"canonical_id": "PF1.TEST.FIX", "points": 3, "first": "2025-01-09", "last": "2025-01-14"}
    ]
    assert "PF1.TEST.FIX" not in {q["canonical_id"] for q in body["quotes"]}

    pin = await load_market_pin(ro_engine=ro, owner_uid=uid, snapshot_id=body["id"])
    assert pin.fixings == {}  # read on first use, one series at a time
    assert [
        (d.isoformat(), v, u) for d, v, u, _s in await pin.fixings_reader.series("PF1.TEST.FIX")
    ] == [
        ("2025-01-09", 0.0291, "percent"),
        ("2025-01-13", 0.0291, "percent"),
        ("2025-01-14", 0.0291, "percent"),
    ]
    listed = await ac.get("/v1/market-snapshots", params={"as_of": AS_OF.isoformat()})
    assert {i["name"]: i["fixing_count"] for i in listed.json()["items"]}["PF1 fixings"] == 3
    assert await load_snapshot_fixings(ro, body["id"]) == {
        "PF1.TEST.FIX": await pin.fixings_reader.series("PF1.TEST.FIX")
    }

    # A later value of the series does not reach the snapshot until :refreeze.
    md.fixing = 0.0301
    again = await load_market_pin(ro_engine=ro, owner_uid=uid, snapshot_id=body["id"])
    assert (await again.fixings_reader.series("PF1.TEST.FIX"))[0][1] == 0.0291
    refrozen = await ac.post(f"/v1/market-snapshots/{body['id']}:refreeze")
    assert refrozen.status_code == 200, refrozen.text
    after = await load_market_pin(ro_engine=ro, owner_uid=uid, snapshot_id=body["id"])
    assert {v for _d, v, _u, _s in await after.fixings_reader.series("PF1.TEST.FIX")} == {0.0301}


async def test_snapshot_coverage_and_run_refusal(client: tuple[AsyncClient, str, _FakeMd]) -> None:
    ac, _uid, _md = client
    early = (await ac.post("/v1/curves", json=_curve("Cov early", 0.02))).json()
    book = (await ac.post("/v1/books", json={"name": "Cov desk", "currency": "EUR"})).json()
    sub = (
        await ac.post(
            "/v1/books", json={"name": "Cov sub", "currency": "EUR", "parent_book_id": book["id"]}
        )
    ).json()
    old_snap = (
        await ac.post(
            "/v1/market-snapshots",
            json={"name": "Cov A", "as_of": AS_OF.isoformat(), "scope": "all"},
        )
    ).json()
    # Objects created after the snapshot: a curve set over a new curve.
    late = (await ac.post("/v1/curves", json=_curve("Cov late", 0.03))).json()
    curve_set = await ac.post(
        "/v1/curve-sets",
        json={"name": "Cov set", "body": {"curves": [{"curve_id": late["id"]}]}},
    )
    assert curve_set.status_code == 201, curve_set.text
    cs = curve_set.json()
    trades = []
    for i, pricing in enumerate(
        [{"curve_set_id": cs["id"]}, {"curves": [{"id": early["id"]}]}, {"curve_set_id": cs["id"]}]
    ):
        body = {"name": f"cov-{i}", "request": {"pricing": pricing, "notional": 1.0}}
        trades.append((await ac.post("/v1/swaps/ir", json=body)).json())
    for target, chunk in ((book, trades[:2]), (sub, trades[2:])):
        added = await ac.post(
            f"/v1/books/{target['id']}/positions",
            json={"positions": [{"product_kind": "swaps_ir", "trade_id": t["id"]} for t in chunk]},
        )
        assert added.status_code == 201, added.text

    cov = (
        await ac.get(
            f"/v1/market-snapshots/{old_snap['id']}/coverage", params={"book_id": book["id"]}
        )
    ).json()
    assert cov["positions"] == 3
    assert cov["covered"] == 1  # the trade on the early curve
    assert cov["complete"] is False
    assert {(m["kind"], m["name"], m["positions"]) for m in cov["missing_items"]} == {
        ("curve_set", "Cov set", 2),
        ("curve", "Cov late", 2),  # transitively, through the curve set
    }
    only_top = (
        await ac.get(
            f"/v1/market-snapshots/{old_snap['id']}/coverage",
            params={"book_id": book["id"], "include_sub_books": "false"},
        )
    ).json()
    assert (only_top["positions"], only_top["covered"]) == (2, 1)

    refused = await ac.post(
        "/v1/runs", json={"book_id": book["id"], "market_snapshot_id": old_snap["id"]}
    )
    assert refused.status_code == 422, refused.text
    err = refused.json()
    assert err["code"] == "snapshot_incomplete"
    assert err["details"][0]["affected_positions"] == 2
    assert err["details"][0]["missing_count"] == 2
    assert "Build a snapshot dated" in err["details"][0]["hint"]
    assert {d.get("name") for d in err["details"][1:]} == {"Cov set", "Cov late"}
    value = await ac.post(
        f"/v1/books/{book['id']}:value", json={"market_snapshot_id": old_snap["id"]}
    )
    assert value.json()["code"] == "snapshot_incomplete"
    partial = await ac.post(
        "/v1/runs",
        json={
            "book_id": book["id"],
            "market_snapshot_id": old_snap["id"],
            "config": {"allow_partial": True},
        },
    )
    assert partial.status_code == 202, partial.text
    assert partial.json()["manifest"]["coverage"] == {
        "positions": 3,
        "covered": 1,
        "complete": False,
        "missing_count": 2,
    }

    new_snap = (
        await ac.post(
            "/v1/market-snapshots",
            json={"name": "Cov B", "as_of": AS_OF.isoformat(), "scope": "all"},
        )
    ).json()
    full = (
        await ac.get(
            f"/v1/market-snapshots/{new_snap['id']}/coverage", params={"book_id": book["id"]}
        )
    ).json()
    assert (full["complete"], full["covered"], full["missing_items"]) == (True, 3, [])
    ok = await ac.post(
        "/v1/runs", json={"book_id": book["id"], "market_snapshot_id": new_snap["id"]}
    )
    assert ok.status_code == 202, ok.text
    covering = (await ac.get("/v1/market-snapshots", params={"covers_book_id": book["id"]})).json()[
        "items"
    ]
    assert [s["id"] for s in covering] == [new_snap["id"]]
    ghost = await ac.get(
        f"/v1/market-snapshots/{new_snap['id']}/coverage", params={"book_id": str(uuid.uuid4())}
    )
    assert ghost.json()["code"] == "book_not_found"
