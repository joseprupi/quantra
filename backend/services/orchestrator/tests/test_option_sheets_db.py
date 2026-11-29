"""DB-backed integration tests for ``/v1/option-sheets`` (migration app/0017).

Gated behind ``orchestrator_db`` (same DSN convention as
``test_entity_versions_db.py``): runs the real repository SQL (summary list
without the sheet, ``ANY(:resource_ids)`` version lookup, partial unique,
CHECK constraints, the audit trail) against a migrated Postgres.
"""

from __future__ import annotations

import os
import secrets
import uuid
from collections.abc import AsyncIterator

import pytest
import pytest_asyncio
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncEngine, create_async_engine

from quantra_common.settings import Environment, LogLevel
from quantra_orchestrator.app import create_app
from quantra_orchestrator.auth.api_keys import SqlApiKeyLookup, hash_api_key
from quantra_orchestrator.settings import OrchestratorSettings
from quantra_orchestrator.sheets.bundled import load_document, seed_curves, seed_payload

pytestmark = pytest.mark.orchestrator_db

APP_RO_DSN_ENV: str = "QUANTRA_ORCHESTRATOR_TEST_APP_RO_DSN"
APP_RW_DSN_ENV: str = "QUANTRA_ORCHESTRATOR_TEST_APP_RW_DSN"
ADMIN_DSN_ENV: str = "QUANTRA_ORCHESTRATOR_TEST_ADMIN_DSN"


def _env_or_skip(name: str, reason: str) -> str:
    value = os.environ.get(name)
    if not value:
        pytest.skip(reason, allow_module_level=False)
    return value


@pytest.fixture
def app_ro_dsn() -> str:
    return _env_or_skip(APP_RO_DSN_ENV, f"Set {APP_RO_DSN_ENV} to an app_ro DSN.")


@pytest.fixture
def app_rw_dsn() -> str:
    return _env_or_skip(APP_RW_DSN_ENV, f"Set {APP_RW_DSN_ENV} to an app_rw DSN.")


@pytest.fixture
def admin_dsn() -> str:
    return _env_or_skip(ADMIN_DSN_ENV, f"Set {ADMIN_DSN_ENV} to an admin DSN.")


@pytest_asyncio.fixture
async def app_ro_engine(app_ro_dsn: str) -> AsyncIterator[AsyncEngine]:
    engine = create_async_engine(app_ro_dsn, pool_pre_ping=True)
    try:
        yield engine
    finally:
        await engine.dispose()


@pytest_asyncio.fixture
async def app_rw_engine(app_rw_dsn: str) -> AsyncIterator[AsyncEngine]:
    engine = create_async_engine(app_rw_dsn, pool_pre_ping=True)
    try:
        yield engine
    finally:
        await engine.dispose()


@pytest_asyncio.fixture
async def admin_engine(admin_dsn: str) -> AsyncIterator[AsyncEngine]:
    engine = create_async_engine(admin_dsn, isolation_level="AUTOCOMMIT")
    try:
        yield engine
    finally:
        await engine.dispose()


@pytest_asyncio.fixture
async def seeded_user(admin_engine: AsyncEngine) -> AsyncIterator[tuple[str, str]]:
    """Provision an ``app.users`` + ``app.api_keys`` pair; clean up owned rows."""

    uid = f"orch-os-it-{uuid.uuid4().hex}"
    raw_key = f"qkk_orch_os_{secrets.token_urlsafe(20)}"
    api_key_id = str(uuid.uuid4())

    async with admin_engine.begin() as conn:
        await conn.execute(
            text(
                "INSERT INTO app.users (uid, email, display_name, tier) "
                "VALUES (:uid, :email, :name, 'free') ON CONFLICT (uid) DO NOTHING"
            ),
            {"uid": uid, "email": f"{uid}@example.com", "name": "Option Sheets IT"},
        )
        await conn.execute(
            text(
                "INSERT INTO app.api_keys (id, owner_uid, name, key_hash) "
                "VALUES (:id, :uid, :name, :digest)"
            ),
            {
                "id": api_key_id,
                "uid": uid,
                "name": "option-sheets integration",
                "digest": hash_api_key(raw_key),
            },
        )

    try:
        yield uid, raw_key
    finally:
        async with admin_engine.begin() as conn:
            await conn.execute(text("DELETE FROM app.api_keys WHERE id = :id"), {"id": api_key_id})
            # The admin/migration role is the only one allowed to prune
            # the audit trail (retention ops); app roles cannot.
            for table in ("entity_versions", "option_sheets", "curves"):
                await conn.execute(
                    text(f"DELETE FROM app.{table} WHERE owner_uid = :uid"),  # noqa: S608
                    {"uid": uid},
                )
            await conn.execute(text("DELETE FROM app.users WHERE uid = :uid"), {"uid": uid})


@pytest.fixture
def settings() -> OrchestratorSettings:
    return OrchestratorSettings(
        env=Environment.DEV,
        log_level=LogLevel.WARNING,
        build_sha="it-option-sheets",
    )


@pytest_asyncio.fixture
async def asgi_client(
    settings: OrchestratorSettings,
    app_rw_engine: AsyncEngine,
    app_ro_engine: AsyncEngine,
) -> AsyncIterator[AsyncClient]:
    lookup = SqlApiKeyLookup(app_ro_engine)
    instance: FastAPI = create_app(
        settings,
        api_key_lookup=lookup,
        app_rw_engine=app_rw_engine,
        app_ro_engine=app_ro_engine,
    )
    transport = ASGITransport(app=instance)
    async with AsyncClient(transport=transport, base_url="http://testserver") as ac:
        yield ac


# ---------------------------------------------------------------------------
# Lifecycle
# ---------------------------------------------------------------------------


async def test_option_sheet_lifecycle(
    asgi_client: AsyncClient,
    seeded_user: tuple[str, str],
    admin_engine: AsyncEngine,
) -> None:
    uid, raw_key = seeded_user
    h = {"X-API-Key": raw_key}
    base = "/v1/option-sheets"
    created = await asgi_client.post(base, json=seed_payload("synthetic_index_c"), headers=h)
    assert created.status_code == 201, created.text
    sid = created.json()["id"]
    await asgi_client.post(base, json=seed_payload("andreasen_huge_2010"), headers=h)

    listed = await asgi_client.get(base, params={"sort": "name"}, headers=h)
    assert listed.status_code == 200, listed.text
    items = listed.json()["items"]
    assert [i["name"] for i in items] == [
        "Andreasen-Huge 2010 (published)",
        "Index C (RUT-like)",
    ]
    assert all("sheet" not in i and i["version"] == 1 for i in items)
    only = await asgi_client.get(base, params={"kind": "published"}, headers=h)
    assert [i["kind"] for i in only.json()["items"]] == ["published"]

    body = (await asgi_client.get(f"{base}/{sid}/sheet", headers=h)).json()
    doc = load_document("synthetic_index_c")
    assert body["sheet"] == doc["sheet"]
    assert body["spot"] == doc["spot"]

    dup = await asgi_client.post(base, json=seed_payload("synthetic_index_c"), headers=h)
    assert dup.status_code == 409

    patched = await asgi_client.patch(
        f"{base}/{sid}",
        json={"name": "RUT-like (mine)", "filter": {"max_relative_spread": 0.1}},
        headers={**h, "X-Change-Reason": "rename"},
    )
    assert patched.status_code == 200, patched.text
    assert patched.json()["version"] == 2
    assert (await asgi_client.delete(f"{base}/{sid}", headers=h)).status_code == 204
    restored = await asgi_client.post(f"{base}/{sid}:restore", headers=h)
    assert restored.json()["version"] == 4
    versions = (await asgi_client.get(f"{base}/{sid}/versions", headers=h)).json()["items"]
    assert [v["change_type"] for v in versions] == ["restore", "delete", "amend", "create"]
    assert versions[2]["change_reason"] == "rename"

    async with admin_engine.connect() as conn:
        row = (
            await conn.execute(
                text(
                    "SELECT kind, lines, expiries, quote_filter, owner_uid, "
                    "jsonb_typeof(sheet->'sheet'->'quotes') AS q "
                    "FROM app.option_sheets WHERE id = CAST(:id AS uuid)"
                ),
                {"id": sid},
            )
        ).one()
    assert (row.kind, row.lines, row.expiries, row.owner_uid, row.q) == (
        "synthetic",
        4680,
        39,
        uid,
        "array",
    )
    assert row.quote_filter == {"max_relative_spread": 0.1}


async def test_curve_refs_round_trip_and_checks(
    asgi_client: AsyncClient,
    seeded_user: tuple[str, str],
    admin_engine: AsyncEngine,
) -> None:
    """0018: ``discount_curve_id`` / ``dividend_curve_id`` are real uuid FKs."""

    _uid, raw_key = seeded_user
    h = {"X-API-Key": raw_key}
    curve_body = next(c for c in seed_curves() if c["currency"] == "USD")
    curve = await asgi_client.post("/v1/curves", json=curve_body, headers=h)
    assert curve.status_code == 201, curve.text
    curve_id = curve.json()["id"]
    body = {**seed_payload("andreasen_huge_2010"), "discount_curve_id": curve_id}
    created = await asgi_client.post("/v1/option-sheets", json=body, headers=h)
    assert created.status_code == 201, created.text
    s = created.json()
    assert (s["discount_curve_id"], s["dividend_curve_id"]) == (curve_id, None)
    sheet = (await asgi_client.get(f"/v1/option-sheets/{s['id']}/sheet", headers=h)).json()
    assert sheet["option_sheet"]["discount_curve_id"] == curve_id

    unknown = str(uuid.uuid4())
    bad = await asgi_client.patch(
        f"/v1/option-sheets/{s['id']}", json={"dividend_curve_id": unknown}, headers=h
    )
    assert bad.status_code == 422
    assert bad.json()["details"][0] == {
        "path": "dividend_curve_id",
        "curve_id": unknown,
        "reason": "curve_not_found",
    }
    both = await asgi_client.patch(
        f"/v1/option-sheets/{s['id']}",
        json={"dividend_curve_id": curve_id, "discount_curve_id": None},
        headers=h,
    )
    assert both.status_code == 200, both.text
    assert (both.json()["discount_curve_id"], both.json()["dividend_curve_id"]) == (
        None,
        curve_id,
    )
    async with admin_engine.connect() as conn:
        row = (
            await conn.execute(
                text(
                    "SELECT discount_curve_id, dividend_curve_id::text AS d "
                    "FROM app.option_sheets WHERE id = CAST(:id AS uuid)"
                ),
                {"id": s["id"]},
            )
        ).one()
        cols = {
            r.column_name
            for r in await conn.execute(
                text(
                    "SELECT column_name FROM information_schema.columns "
                    "WHERE table_schema = 'app' AND table_name = 'option_sheets'"
                )
            )
        }
    assert row.discount_curve_id is None
    assert row.d == curve_id
    assert "rates" not in cols
    # A curve the soft delete removed is refused on the next write.
    assert (await asgi_client.delete(f"/v1/curves/{curve_id}", headers=h)).status_code == 204
    gone = await asgi_client.patch(
        f"/v1/option-sheets/{s['id']}", json={"discount_curve_id": curve_id}, headers=h
    )
    assert gone.status_code == 422


async def test_kind_check_constraint(
    seeded_user: tuple[str, str],
    admin_engine: AsyncEngine,
) -> None:
    uid, _ = seeded_user
    with pytest.raises(IntegrityError):
        async with admin_engine.begin() as conn:
            await conn.execute(
                text(
                    "INSERT INTO app.option_sheets (owner_uid, name, kind, underlying_id, "
                    "as_of_date, spot, lines, expiries, strike_min, strike_max, sheet) VALUES "
                    "(:uid, 'x', 'vendor', 'X', '2025-01-01', 1, 1, 1, 1, 1, '{}'::jsonb)"
                ),
                {"uid": uid},
            )


async def test_swaption_cube_round_trip_and_spot_constraint(
    asgi_client: AsyncClient,
    seeded_user: tuple[str, str],
    admin_engine: AsyncEngine,
) -> None:
    """0029: a swaption cube has no spot; every other kind keeps spot > 0."""

    uid, raw_key = seeded_user
    h = {"X-API-Key": raw_key}
    cube = {
        "as_of_date": "2025-01-15",
        "swap_index_id": "EUR_SWAP_6M",
        "volatility_type": "Normal",
        "expiries": [{"n": 1, "unit": "Years"}],
        "tenors": [{"n": 10, "unit": "Years"}],
        "strikes": [0.0],
        "vols": [[[0.0081]]],
    }
    created = await asgi_client.post(
        "/v1/option-sheets",
        json={"name": "ATM cube", "kind": "swaption_cube", "cube": cube},
        headers=h,
    )
    assert created.status_code == 201, created.text
    assert created.json()["spot"] is None
    sid = created.json()["id"]
    body = (await asgi_client.get(f"/v1/option-sheets/{sid}/sheet", headers=h)).json()
    assert body["cube"]["vols"] == [[[0.0081]]]
    listed = await asgi_client.get("/v1/option-sheets", params={"kind": "swaption_cube"}, headers=h)
    assert [i["name"] for i in listed.json()["items"]] == ["ATM cube"]
    insert = (
        "INSERT INTO app.option_sheets (owner_uid, name, kind, underlying_id, as_of_date, spot, "
        "lines, expiries, strike_min, strike_max, sheet) VALUES (:uid, :name, :kind, 'X', "
        "'2025-01-01', :spot, 1, 1, 1, 1, '{}'::jsonb)"
    )
    for kind, spot in (("pasted", None), ("swaption_cube", 1.0)):
        with pytest.raises(IntegrityError):
            async with admin_engine.begin() as conn:
                await conn.execute(
                    text(insert), {"uid": uid, "name": f"x-{kind}", "kind": kind, "spot": spot}
                )
