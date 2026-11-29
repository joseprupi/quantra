"""``/v1/option-sheets``: the option-sheet entity routes.

Hermetic: the ``FakeEngine`` pair from conftest is driven by a tiny in-memory
``app.option_sheets`` + ``app.entity_versions`` emulation that understands the
statements the generic repository emits, so the tests cover the route logic
(parse → summary → stored row, list without the sheet, versions, patch rules,
typed errors) and assert the SQL stays owner-scoped. The real database path is
covered by ``test_option_sheets_db.py`` (``orchestrator_db``) and the live run.
"""

from __future__ import annotations

import json
import math
import re
import uuid
from collections.abc import Iterator
from datetime import UTC, date, datetime, timedelta
from typing import Any

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from quantra_common.auth.context import ApiKeyRecord
from quantra_common.settings import Environment, LogLevel
from quantra_orchestrator.api import option_sheets as api
from quantra_orchestrator.app import create_app
from quantra_orchestrator.data.specs import OPTION_SHEETS_SPEC
from quantra_orchestrator.engine import get_engine_client
from quantra_orchestrator.md import get_md_client
from quantra_orchestrator.settings import OrchestratorSettings
from quantra_orchestrator.sheets import curve_dfs
from quantra_orchestrator.sheets import generator as sheet_generator
from quantra_orchestrator.sheets.bundled import load_document, seed_payload

KEY_A, KEY_B = "key-a", "key-b"
HA, HB = {"X-API-Key": KEY_A}, {"X-API-Key": KEY_B}
BASE = "/v1/option-sheets"

_HEADER = (
    "underlying_symbol,quote_date,root,expiration,strike,option_type,bid_eod,ask_eod,"
    "trade_volume,open_interest,underlying_bid_eod,underlying_ask_eod"
)
CSV = (
    _HEADER
    + """
^IDX,2025-06-16,IDX,2025-07-18,95,C,6.1,6.3,10,100,99.9,100.1
^IDX,2025-06-16,IDX,2025-07-18,95,P,0.9,1.1,5,50,99.9,100.1
^IDX,2025-06-16,IDX,2025-07-18,105,C,1.0,1.2,7,70,99.9,100.1
^IDX,2025-06-16,IDX,2025-07-18,105,P,5.8,6.0,3,30,99.9,100.1
^IDX,2025-06-16,IDX,2025-08-15,100,C,3.9,4.1,1,10,99.9,100.1
^IDX,2025-06-16,IDX,2025-08-15,100,P,3.5,3.7,1,10,99.9,100.1
"""
)


# ---------------------------------------------------------------------------
# In-memory table emulation
# ---------------------------------------------------------------------------

_SCALARS = OPTION_SHEETS_SPEC.scalar_columns
_JSONB = OPTION_SHEETS_SPEC.jsonb_columns


CURVE_A = "11111111-1111-4111-8111-111111111111"  # user-A, USD, 2025-06-16
CURVE_A_EUR = "22222222-2222-4222-8222-222222222222"  # user-A, EUR
CURVE_B = "33333333-3333-4333-8333-333333333333"  # user-B
CURVE_GONE = "44444444-4444-4444-8444-444444444444"  # user-A, soft-deleted


class Store:
    def __init__(self) -> None:
        self.rows: dict[str, dict[str, Any]] = {}
        self.versions: list[dict[str, Any]] = []
        self.statements: list[tuple[str, dict[str, Any]]] = []
        self.curves: dict[str, dict[str, Any]] = {
            CURVE_A: _curve(CURVE_A, "user-A", "USD flat 4%", "USD"),
            CURVE_A_EUR: _curve(CURVE_A_EUR, "user-A", "EUR curve", "EUR"),
            CURVE_B: _curve(CURVE_B, "user-B", "B's curve", "USD"),
            CURVE_GONE: {**_curve(CURVE_GONE, "user-A", "gone", "USD"), "deleted": True},
        }

    def _curve_rows(self, params: dict[str, Any]) -> list[dict[str, Any]]:
        c = self.curves.get(str(params["id"]))
        if c is None or c["owner_uid"] != params["owner"] or c.get("deleted"):
            return []
        return [{k: v for k, v in c.items() if k not in ("owner_uid", "deleted")}]

    @staticmethod
    def _project(row: dict[str, Any], sql: str) -> dict[str, Any]:
        cols = re.findall(r"t\.(\w+)", sql.split("FROM app.option_sheets", 1)[0])
        return {c: row[c] for c in cols if c in row}

    def handle(self, sql: str, params: dict[str, Any]) -> list[dict[str, Any]]:  # noqa: PLR0911, PLR0912
        self.statements.append((sql, params))
        if "FROM app.curves" in sql:
            assert "owner_uid = :owner" in sql
            assert "deleted_at IS NULL" in sql
            return self._curve_rows(params)
        if sql.startswith("INSERT INTO app.option_sheets"):
            now = datetime.now(UTC)
            row: dict[str, Any] = {"id": str(uuid.uuid4()), "owner_uid": params["owner_uid"]}
            for c in _SCALARS:
                row[c] = params[c]
            for c in _JSONB:
                row[c] = json.loads(params[c]) if params[c] is not None else None
            if any(
                r["owner_uid"] == row["owner_uid"]
                and r["name"] == row["name"]
                and r["deleted_at"] is None
                for r in self.rows.values()
            ):
                from sqlalchemy.exc import IntegrityError  # noqa: PLC0415

                raise IntegrityError(
                    "INSERT", {}, Exception("uq_option_sheets_owner_name_active violated")
                )
            row.update(created_at=now, updated_at=now, deleted_at=None)
            self.rows[row["id"]] = row
            return [_public(row)]
        if sql.startswith("INSERT INTO app.entity_versions"):
            n = 1 + max(
                (v["version_no"] for v in self.versions if v["entity_id"] == params["entity_id"]),
                default=0,
            )
            self.versions.append({**params, "version_no": n, "changed_at": datetime.now(UTC)})
            return []
        if "MAX(v.version_no)" in sql and "resource_ids" in params:
            # latest_versions(); the per-row version subquery of a SELECT on
            # app.option_sheets is handled by the projection below.
            out: dict[str, int] = {}
            for v in self.versions:
                if (
                    v["owner_uid"] == params["owner_uid"]
                    and v["entity_id"] in params["resource_ids"]
                ):
                    out[v["entity_id"]] = max(out.get(v["entity_id"], 0), v["version_no"])
            return [{"entity_id": k, "version_no": n} for k, n in out.items()]
        if "FROM app.entity_versions" in sql and "FROM app.option_sheets" not in sql:
            vs = [
                v
                for v in self.versions
                if v["entity_id"] == params["resource_id"] and v["owner_uid"] == params["owner_uid"]
            ]
            meta = ("version_no", "change_type", "change_reason", "changed_by_uid",
                    "changed_by_email", "changed_at", "request_id")  # fmt: skip
            if "version_no = :version_no" in sql:
                vs = [v for v in vs if v["version_no"] == params["version_no"]]
                return [
                    {**{k: v[k] for k in meta}, "payload": json.loads(v["payload"])} for v in vs
                ]
            return [{k: v[k] for k in meta} for v in sorted(vs, key=lambda v: -v["version_no"])]
        if sql.startswith("SELECT") and "FROM app.option_sheets" in sql:
            rows = [r for r in self.rows.values() if r["owner_uid"] == params["owner_uid"]]
            if "t.id = :resource_id" in sql:
                rows = [r for r in rows if r["id"] == params["resource_id"]]
            if "deleted_at IS NULL" in sql:
                rows = [r for r in rows if r["deleted_at"] is None]
            for key, value in params.items():
                if key.startswith("f_"):
                    rows = [r for r in rows if r[key[2:]] == value]
            return [self._project(_public(r), sql) for r in rows]
        if sql.startswith("UPDATE app.option_sheets"):
            target = self.rows.get(params["resource_id"])
            if target is None or target["owner_uid"] != params["owner_uid"]:
                return []
            if "SET deleted_at = now()" in sql:
                if target["deleted_at"] is not None:
                    return []
                target["deleted_at"] = datetime.now(UTC)
                return [_public(target)]
            if "SET deleted_at = NULL" in sql:
                target["deleted_at"] = None
                return [_public(target)]
            if target["deleted_at"] is not None:
                return []
            for key, value in params.items():
                if key in _JSONB:
                    target[key] = json.loads(value) if value is not None else None
                elif key in _SCALARS:
                    target[key] = value
            target["updated_at"] = datetime.now(UTC)
            return [_public(target)]
        return []


def _public(row: dict[str, Any]) -> dict[str, Any]:
    return {k: v for k, v in row.items() if k != "owner_uid"}


def _curve(curve_id: str, owner: str, name: str, currency: str) -> dict[str, Any]:
    return {
        "id": curve_id,
        "owner_uid": owner,
        "name": name,
        "currency": currency,
        "day_counter": "Actual365Fixed",
        "helper_kind": None,
        "reference_date": date(2025, 6, 16),
        "points": [
            {"point_type": "ZeroRatePoint", "point": {"date": "2025-06-16", "zero_rate": 0.04}},
            {"point_type": "ZeroRatePoint", "point": {"date": "2055-06-16", "zero_rate": 0.04}},
        ],
        "body": {"bootstrap_trait": "InterpolatedZero", "interpolator": "Linear"},
    }


@pytest.fixture
def store(fake_rw_engine: Any, fake_ro_engine: Any) -> Store:
    s = Store()
    fake_rw_engine.set_handler(s.handle)
    fake_ro_engine.set_handler(s.handle)
    return s


@pytest.fixture
def app(store: Store, fake_rw_engine: Any, fake_ro_engine: Any) -> FastAPI:
    keys = {
        KEY_A: ApiKeyRecord(
            api_key_id="a", owner_uid="user-A", name="A", email="a@x", tier="free", active=True
        ),
        KEY_B: ApiKeyRecord(
            api_key_id="b", owner_uid="user-B", name="B", email="b@x", tier="free", active=True
        ),
    }

    async def _lookup(key: str) -> ApiKeyRecord | None:
        return keys.get(key)

    app = create_app(
        OrchestratorSettings(env=Environment.DEV, log_level=LogLevel.WARNING, build_sha="t"),
        api_key_lookup=_lookup,
        app_rw_engine=fake_rw_engine,
        app_ro_engine=fake_ro_engine,
    )
    # The generate route reads the curve through MD + the engine; the tests
    # replace ``curve_dfs.curve_discounts`` so the clients are never called.
    app.dependency_overrides[get_md_client] = object
    app.dependency_overrides[get_engine_client] = object
    return app


@pytest.fixture
def client(app: FastAPI) -> Iterator[TestClient]:
    with TestClient(app, raise_server_exceptions=False) as c:
        yield c


def _create_seed(client: TestClient, sheet_id: str = "synthetic_index_c") -> dict[str, Any]:
    resp = client.post(BASE, json=seed_payload(sheet_id), headers=HA)
    assert resp.status_code == 201, resp.text
    body: dict[str, Any] = resp.json()
    return body


# ---------------------------------------------------------------------------
# Create
# ---------------------------------------------------------------------------


def test_create_from_seed_json_summary_and_get_sheet(client: TestClient, store: Store) -> None:
    created = _create_seed(client)
    doc = load_document("synthetic_index_c")
    assert "sheet" not in created
    assert created["name"] == "Index C (RUT-like)"
    assert created["kind"] == "synthetic"
    assert created["underlying_id"] == "INDEX_C"
    assert created["as_of_date"] == "2025-06-16"
    assert created["spot"] == 2500.0
    assert created["spot_from"] == "sheet"
    assert created["currency"] == "USD"
    assert created["lines"] == 4680
    assert created["expiries"] == 39
    assert created["strike_min"] == min(q["strike"] for q in doc["sheet"]["quotes"])
    assert created["strike_max"] == max(q["strike"] for q in doc["sheet"]["quotes"])
    assert created["version"] == 1
    assert created["filter"] is None
    assert "rates" not in created
    assert created["discount_curve_id"] is None
    assert created["dividend_curve_id"] is None
    assert created["provenance"]["license"] == "synthetic (Quantra)"
    # Stored = the converter body, nothing else.
    row = next(iter(store.rows.values()))
    assert row["sheet"] == {k: doc[k] for k in ("as_of_date", "spot", "sheet")}
    assert row["owner_uid"] == "user-A"
    # One audit row, same transaction, entity_type = the table.
    assert [v["entity_type"] for v in store.versions] == ["option_sheets"]

    full = client.get(f"{BASE}/{created['id']}", headers=HA)
    assert full.status_code == 200
    assert full.json()["sheet"]["sheet"] == doc["sheet"]

    body = client.get(f"{BASE}/{created['id']}/sheet", headers=HA)
    assert body.status_code == 200, body.text
    assert body.headers["cache-control"] == "private, no-store"
    got = body.json()
    assert got["sheet"] == doc["sheet"]
    assert got["spot"] == doc["spot"]
    assert got["as_of_date"] == doc["as_of_date"]
    assert got["licensed"] is False
    assert got["source"]["file"] == f"option_sheet:{created['id']}"
    assert got["source"]["license"] == "synthetic (Quantra)"
    assert got["source"]["spot_from"] == "sheet"
    assert got["source"]["lines"] == 4680
    assert got["option_sheet"]["name"] == "Index C (RUT-like)"
    assert got["option_sheet"]["discount_curve_id"] is None
    assert "rates" not in got["option_sheet"]


def test_create_with_curve_refs_and_their_checks(client: TestClient, store: Store) -> None:
    body = {**seed_payload("dax_sepp_2002"), "discount_curve_id": CURVE_A_EUR}
    resp = client.post(BASE, json=body, headers=HA)
    assert resp.status_code == 201, resp.text
    s = resp.json()
    assert (s["discount_curve_id"], s["dividend_curve_id"]) == (CURVE_A_EUR, None)
    assert store.rows[s["id"]]["discount_curve_id"] == CURVE_A_EUR
    got = client.get(f"{BASE}/{s['id']}/sheet", headers=HA).json()
    assert got["option_sheet"]["discount_curve_id"] == CURVE_A_EUR
    assert got["option_sheet"]["dividend_curve_id"] is None
    # Another user's curve, a deleted one, an unknown one: 422 naming the field.
    for path, curve_id in (
        ("discount_curve_id", CURVE_B),
        ("dividend_curve_id", CURVE_GONE),
        ("dividend_curve_id", str(uuid.uuid4())),
    ):
        bad = {**seed_payload("andreasen_huge_2010"), "name": f"x {curve_id}", path: curve_id}
        resp = client.post(BASE, json=bad, headers=HA)
        assert resp.status_code == 422, resp.text
        err = resp.json()
        assert err["code"] == "option_sheet_invalid"
        assert err["details"] == [{"path": path, "curve_id": curve_id, "reason": "curve_not_found"}]
    # The old ``rates`` blob is gone from the contract.
    rates = {**seed_payload("andreasen_huge_2010"), "rates": {"kind": "flat", "rate": 0.0}}
    assert client.post(BASE, json=rates, headers=HA).status_code == 422


def test_sheet_body_equals_parse_of_the_file(client: TestClient) -> None:
    created = _create_seed(client, "andreasen_huge_2010")
    doc = load_document("andreasen_huge_2010")
    got = client.get(f"{BASE}/{created['id']}/sheet", headers=HA).json()
    ref = client.post("/v1/option-quotes/sheet/parse", json={"sheet": doc}, headers=HA).json()
    for key in ("file", "spot_from", "source", "license"):
        got["source"][key] = ref["source"][key]
    got.pop("option_sheet")
    assert got == ref


def test_create_from_csv_and_from_parse(client: TestClient) -> None:
    resp = client.post(BASE, json={"name": "pasted csv", "kind": "pasted", "csv": CSV}, headers=HA)
    assert resp.status_code == 201, resp.text
    s = resp.json()
    assert (s["kind"], s["lines"], s["expiries"], s["underlying_id"]) == ("pasted", 3, 2, "^IDX")
    assert s["spot"] == pytest.approx(100.0)
    assert s["spot_from"] == "file_bid_ask_mid"
    assert s["provenance"]["source"] == "uploaded csv"

    parsed = client.post(
        "/v1/option-quotes/sheet/parse", json={"csv": CSV, "underlying_id": "IDX"}, headers=HA
    ).json()
    resp2 = client.post(BASE, json={"name": "from parse", "from_parse": parsed}, headers=HA)
    assert resp2.status_code == 201, resp2.text
    s2 = resp2.json()
    assert (s2["kind"], s2["lines"], s2["underlying_id"]) == ("uploaded", 3, "IDX")
    assert s2["spot_from"] == "file_bid_ask_mid"


def test_csv_errors_carry_line_numbers(client: TestClient) -> None:
    bad = CSV.splitlines()[0] + "\n^IDX,2025-06-16,IDX,notadate,95,C,1,2,1,1,99,101\n"
    bad += "^IDX,2025-06-16,IDX,2025-07-18,95,X,1,2,1,1,99,101\n"
    resp = client.post(BASE, json={"name": "bad", "csv": bad}, headers=HA)
    assert resp.status_code == 422
    body = resp.json()
    assert body["code"] == "option_sheet_invalid"
    assert [d["line"] for d in body["details"]] == [2, 3]
    assert "neither call nor put" in body["details"][1]["reason"]
    # A partly bad CSV saves; the parse response names the skipped lines.
    partial = CSV + "^IDX,2025-06-16,IDX,2025-08-15,110,Q,1,2,1,1,99.9,100.1\n"
    parsed = client.post("/v1/option-quotes/sheet/parse", json={"csv": partial}, headers=HA).json()
    assert parsed["source"]["rows_skipped"] == 1
    assert parsed["source"]["rows_skipped_at"][0]["line"] == 8


def test_json_errors_name_the_quote_line(client: TestClient) -> None:
    doc = load_document("dax_sepp_2002")
    sheet = json.loads(json.dumps(doc["sheet"]))
    sheet["quotes"][4]["expiry"] = "soon"
    resp = client.post(
        BASE,
        json={"name": "x", "sheet_json": {"as_of_date": "2002-11-05", "spot": doc["spot"],
                                           "sheet": sheet}},
        headers=HA,
    )  # fmt: skip
    assert resp.status_code == 422
    assert resp.json()["code"] == "option_sheet_invalid"
    assert resp.json()["details"][0]["line"] == 5
    schema = client.post(
        BASE, json={"name": "y", "sheet_json": {"quotes": "nope"}, "spot": 1.0}, headers=HA
    )
    assert schema.status_code == 422
    assert schema.json()["code"] == "option_sheet_invalid"


@pytest.mark.parametrize(
    "body",
    [
        {"name": "n"},
        {"name": "n", "csv": CSV, "sheet_json": {"a": 1}},
        {"name": "n", "csv": CSV, "kind": "licensed_copy"},
        {"name": "n", "from_parse": {"as_of_date": "2025-06-16", "spot": {}, "sheet": {},
                                     "licensed": True, "source": {}}},
        {"name": "n", "from_parse": {"spot": {}, "sheet": {}}},
    ],
)  # fmt: skip
def test_create_refusals(client: TestClient, body: dict[str, Any]) -> None:
    resp = client.post(BASE, json=body, headers=HA)
    assert resp.status_code == 422, resp.text
    assert resp.json()["code"] == "option_sheet_invalid"


def test_too_large(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(api, "MAX_SHEET_BYTES", 200)
    resp = client.post(BASE, json={"name": "big", "csv": CSV}, headers=HA)
    assert resp.status_code == 422
    assert resp.json()["code"] == "option_sheet_too_large"
    assert resp.json()["details"][0]["limit_bytes"] == 200


def test_name_conflict(client: TestClient) -> None:
    _create_seed(client)
    again = client.post(BASE, json=seed_payload("synthetic_index_c"), headers=HA)
    assert again.status_code == 409
    assert again.json()["code"] == "name_conflict"


# ---------------------------------------------------------------------------
# List / tenancy / patch / delete / versions / export
# ---------------------------------------------------------------------------


def test_list_without_sheet_filters_sort_and_tenancy(client: TestClient, store: Store) -> None:
    c = _create_seed(client, "synthetic_index_c")
    _create_seed(client, "andreasen_huge_2010")
    store.statements.clear()
    resp = client.get(BASE, params={"kind": "published", "sort": "name"}, headers=HA)
    assert resp.status_code == 200, resp.text
    items = resp.json()["items"]
    assert [i["name"] for i in items] == ["Andreasen-Huge 2010 (published)"]
    assert all("sheet" not in i for i in items)
    select = next(sql for sql, _ in store.statements if "FROM app.option_sheets" in sql)
    assert "sheet" not in re.findall(r"t\.(\w+)", select.split("FROM", 1)[0])
    assert "t.owner_uid = :owner_uid" in select
    assert "t.kind = :f_kind" in select
    assert "ORDER BY t.name ASC, t.id ASC" in select
    assert (
        client.get(BASE, params={"underlying": "INDEX_C"}, headers=HA).json()["items"][0]["id"]
        == c["id"]
    )
    assert client.get(BASE, headers=HB).json()["items"] == []
    assert client.get(f"{BASE}/{c['id']}", headers=HB).status_code == 404
    assert client.get(f"{BASE}/{c['id']}/sheet", headers=HB).status_code == 404
    bad = client.get(BASE, params={"sort": "sheet"}, headers=HA)
    assert bad.status_code == 422
    assert bad.json()["code"] == "option_sheet_invalid"


def test_patch_rules_and_versions(client: TestClient, store: Store) -> None:
    c = _create_seed(client, "synthetic_index_b")
    sid = c["id"]
    resp = client.patch(
        f"{BASE}/{sid}",
        json={
            "name": "NDX-like renamed",
            "provenance": {"note": "my note"},
            "filter": {"max_relative_spread": 0.2},
            "discount_curve_id": CURVE_A,
        },
        headers={**HA, "X-Change-Reason": "tidy"},
    )
    assert resp.status_code == 200, resp.text
    s = resp.json()
    assert s["name"] == "NDX-like renamed"
    assert s["provenance"]["note"] == "my note"
    assert s["provenance"]["license"] == "synthetic (Quantra)"  # the rest is kept
    assert s["filter"] == {"max_relative_spread": 0.2}
    assert s["discount_curve_id"] == CURVE_A
    assert s["dividend_curve_id"] is None
    assert s["version"] == 2
    assert store.versions[-1]["change_reason"] == "tidy"
    # The sheet itself cannot be patched.
    assert client.patch(f"{BASE}/{sid}", json={"sheet": {}}, headers=HA).status_code == 422
    assert client.patch(f"{BASE}/{sid}", json={"kind": "edited"}, headers=HA).status_code == 422
    assert client.patch(f"{BASE}/{sid}", json={"rates": None}, headers=HA).status_code == 422
    foreign = client.patch(f"{BASE}/{sid}", json={"dividend_curve_id": CURVE_B}, headers=HA)
    assert foreign.status_code == 422
    assert foreign.json()["details"][0]["path"] == "dividend_curve_id"
    clear = client.patch(
        f"{BASE}/{sid}", json={"filter": None, "discount_curve_id": None}, headers=HA
    ).json()
    assert clear["filter"] is None
    assert clear["discount_curve_id"] is None
    versions = client.get(f"{BASE}/{sid}/versions", headers=HA).json()["items"]
    assert [v["version_no"] for v in versions] == [3, 2, 1]
    v1 = client.get(f"{BASE}/{sid}/versions/1", headers=HA).json()
    assert v1["payload"]["name"] == "Index B (NDX-like)"
    assert v1["payload"]["sheet"]["sheet"]["underlying_id"] == "INDEX_B"
    # Later versions do not store another copy of the (immutable) sheet.
    v3 = client.get(f"{BASE}/{sid}/versions/3", headers=HA).json()
    assert v3["payload"]["sheet"] == {"unchanged_since_version": 1}


def test_delete_restore(client: TestClient) -> None:
    c = _create_seed(client)
    sid = c["id"]
    assert client.delete(f"{BASE}/{sid}", headers=HA).status_code == 204
    assert client.get(f"{BASE}/{sid}", headers=HA).status_code == 404
    assert client.get(BASE, headers=HA).json()["items"] == []
    restored = client.post(f"{BASE}/{sid}:restore", headers=HA)
    assert restored.status_code == 200, restored.text
    assert restored.json()["version"] == 3
    kinds = [
        v["change_type"] for v in client.get(f"{BASE}/{sid}/versions", headers=HA).json()["items"]
    ]
    assert kinds == ["restore", "delete", "create"]


def test_export_is_reimportable(client: TestClient) -> None:
    c = _create_seed(client, "dax_sepp_2002")
    for resp in (
        client.get(f"{BASE}/{c['id']}/export", headers=HA),
        client.post(f"{BASE}/{c['id']}/download", headers=HA),
    ):
        assert resp.status_code == 200
        assert resp.headers["content-disposition"].startswith("attachment; filename=")
        doc = resp.json()
        assert doc["_option_sheet"]["name"] == "DAX 2002, Sepp (published)"
        assert doc["sheet"] == load_document("dax_sepp_2002")["sheet"]
    again = client.post(BASE, json={"name": "DAX copy", "sheet_json": doc}, headers=HA)
    assert again.status_code == 201, again.text
    assert again.json()["lines"] == c["lines"]


# ---------------------------------------------------------------------------
# Generate
# ---------------------------------------------------------------------------


GEN = {"name": "g", "profile": "index_c", "regime": "calm", "seed": 7, "discount_curve_id": CURVE_A}


def _flat_discounts(rate: float) -> Any:
    """A ``curve_discounts`` stand-in: flat continuous ``rate`` from the curve's date."""

    calls: list[dict[str, Any]] = []

    async def fake(curve: Any, *, horizon: date, md_client: Any, engine_client: Any) -> Any:
        calls.append({"curve": curve, "horizon": horizon})
        ref = curve.reference_date
        n = (horizon - ref).days + 1
        return curve_dfs.CurveDiscounts(
            curve_id=curve.id,
            curve_name=curve.name,
            reference_date=ref,
            dates=tuple(ref + timedelta(days=i) for i in range(n)),
            discount_factors=tuple(math.exp(-rate * i / 365.0) for i in range(n)),
        )

    fake.calls = calls  # type: ignore[attr-defined]
    return fake


def test_generate_503_without_quantlib(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(sheet_generator, "quantlib_available", lambda: False)
    resp = client.post(f"{BASE}/generate", json=GEN, headers=HA)
    assert resp.status_code == 503
    assert resp.json()["code"] == "option_sheets_generator_unavailable"


def test_generate_validation(client: TestClient) -> None:
    for body in (
        {**GEN, "profile": "index_z"},
        {k: v for k, v in GEN.items() if k != "discount_curve_id"},  # the curve is required
        {**GEN, "dividend_yield": 2.0},
        {**GEN, "rates": {"kind": "flat", "rate": 0.04}},
    ):
        resp = client.post(f"{BASE}/generate", json=body, headers=HA)
        assert resp.status_code == 422, body


@pytest.mark.skipif(not sheet_generator.quantlib_available(), reason="QuantLib not installed")
def test_generate_curve_refusals(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(curve_dfs, "curve_discounts", _flat_discounts(0.04))
    for curve_id, reason in (
        (CURVE_B, "curve_not_found"),
        (CURVE_GONE, "curve_not_found"),
        (CURVE_A_EUR, "currency_mismatch"),
    ):
        resp = client.post(
            f"{BASE}/generate", json={**GEN, "discount_curve_id": curve_id}, headers=HA
        )
        assert resp.status_code == 422, resp.text
        err = resp.json()
        assert err["code"] == "option_sheet_invalid"
        assert err["details"][0]["path"] == "discount_curve_id"
        assert err["details"][0]["reason"] == reason
    eur = client.post(
        f"{BASE}/generate",
        json={**GEN, "discount_curve_id": CURVE_A_EUR, "currency": "EUR"},
        headers=HA,
    )
    assert eur.status_code == 201, eur.text
    assert eur.json()["currency"] == "EUR"

    async def unbuildable(curve: Any, **_: Any) -> Any:
        raise curve_dfs.CurveDiscountsError("no quotes", [{"curve_id": curve.id}])

    monkeypatch.setattr(curve_dfs, "curve_discounts", unbuildable)
    resp = client.post(f"{BASE}/generate", json={**GEN, "name": "g2"}, headers=HA)
    assert resp.status_code == 422
    assert resp.json()["details"] == [{"path": "discount_curve_id", "curve_id": CURVE_A}]


@pytest.mark.skipif(not sheet_generator.quantlib_available(), reason="QuantLib not installed")
def test_generate_index_c_on_a_flat_4pct_curve_reproduces_the_bundled_quotes(
    client: TestClient, store: Store, monkeypatch: pytest.MonkeyPatch
) -> None:
    fake = _flat_discounts(0.04)
    monkeypatch.setattr(curve_dfs, "curve_discounts", fake)
    resp = client.post(
        f"{BASE}/generate",
        json={**GEN, "name": "gen c", "seed": 301},
        headers=HA,
    )
    assert resp.status_code == 201, resp.text
    s = resp.json()
    assert (s["kind"], s["lines"], s["expiries"]) == ("synthetic", 4680, 39)
    assert s["as_of_date"] == "2025-06-16"  # the curve's reference date
    assert s["discount_curve_id"] == CURVE_A
    assert s["dividend_curve_id"] is None
    assert "rates" not in s
    prov = s["provenance"]
    assert prov["seed"] == 301
    assert prov["regime"] == "calm_small"
    assert prov["generator"].startswith("quantra_orchestrator.sheets.generator")
    assert prov["parameters"]["dividend_yield"] == 0.015  # the profile default
    assert prov["discount_curve"] == {
        "id": CURVE_A,
        "name": "USD flat 4%",
        "reference_date": "2025-06-16",
    }
    # The DF grid reaches the last listed expiry (index_c: quarterlies 3 y).
    assert fake.calls[0]["horizon"] >= date(2028, 6, 16)
    row = store.rows[s["id"]]
    # Same DFs as the flat 4 % the bundled file was made on: same quotes.
    assert row["sheet"]["sheet"]["quotes"] == load_document("synthetic_index_c")["sheet"]["quotes"]
    assert row["sheet"]["sheet"]["id"] == "SYNTHETIC_INDEX_C_CALM_301"
    assert set(row["sheet"]) == {"as_of_date", "spot", "sheet"}
    assert row["discount_curve_id"] == CURVE_A


@pytest.mark.skipif(not sheet_generator.quantlib_available(), reason="QuantLib not installed")
def test_generate_dates_the_sheet_at_the_curve_and_uses_its_dfs(
    client: TestClient, store: Store, monkeypatch: pytest.MonkeyPatch
) -> None:
    store.curves[CURVE_A]["reference_date"] = date(2026, 11, 10)
    monkeypatch.setattr(curve_dfs, "curve_discounts", _flat_discounts(0.05))
    resp = client.post(
        f"{BASE}/generate", json={**GEN, "name": "on 5%", "dividend_yield": 0.02}, headers=HA
    )
    assert resp.status_code == 201, resp.text
    s = resp.json()
    assert s["as_of_date"] == "2026-11-10"
    assert s["provenance"]["parameters"]["dividend_yield"] == 0.02
    quotes = store.rows[s["id"]]["sheet"]["sheet"]["quotes"]
    assert min(q["expiry"] for q in quotes) > "2026-11-10"
    # Put-call parity of the noise-free mids at 5 %: C - P = S e^{-qT} - K e^{-rT}.
    # The quotes carry noise and spreads, so check the sign of the forward
    # versus the strike on a deep line: F = 2500 e^{0.03 T} > 2500.
    atm = [q for q in quotes if q["strike"] == 2600.0 and "call_bid" in q and "put_ask" in q]
    long = max(atm, key=lambda q: q["expiry"])
    assert long["call_bid"] > long["put_ask"]  # 3 y forward ~2732 > 2600


def test_generator_spec_mapping() -> None:
    assert sheet_generator.spec_for("index_b", "calm", 201).regime == "calm_high"
    stressed = sheet_generator.spec_for("index_c", "stressed", 5)
    assert (stressed.regime, stressed.spread_mult) == ("stressed", 2.0)
    assert sheet_generator.spec_for("index_a", "calm", 101, defects=True).broken
    with pytest.raises(ValueError, match="regime"):
        sheet_generator.spec_for("index_a", "panic", 1)
    assert date(2025, 6, 16) == sheet_generator.DEFAULT_AS_OF


# ---------------------------------------------------------------------------
# Input validation is the same on every path
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("row", "reason"),
    [
        ("^IDX,2025-06-16,IDX,2025-07-18,-5,C,1,2,1,1,99.9,100.1", "not positive"),
        ("^IDX,2025-06-16,IDX,2025-07-18,0,C,1,2,1,1,99.9,100.1", "not positive"),
        ("^IDX,2025-06-16,IDX,2025-07-18,inf,C,1,2,1,1,99.9,100.1", "finite"),
        ("^IDX,2025-06-16,IDX,2025-07-18,95,C,-4,2,1,1,99.9,100.1", "negative"),
        ("^IDX,2025-06-16,IDX,2025-07-18,95,C,1,1e999,1,1,99.9,100.1", "finite"),
        ("^IDX,2025-06-16,IDX,2024-07-18,95,C,1,2,1,1,99.9,100.1", "before the sheet date"),
    ],
)
def test_csv_bad_values_are_skipped_with_a_reason(
    client: TestClient, row: str, reason: str
) -> None:
    parsed = client.post(
        "/v1/option-quotes/sheet/parse", json={"csv": CSV + row + "\n"}, headers=HA
    )
    assert parsed.status_code == 200, parsed.text
    skipped = parsed.json()["source"]["rows_skipped_at"]
    assert len(skipped) == 1
    assert reason in skipped[0]["reason"]
    created = client.post(BASE, json={"name": f"s {reason}", "csv": CSV + row + "\n"}, headers=HA)
    assert created.status_code == 201, created.text
    assert created.json()["strike_min"] > 0


def test_sheet_json_bad_as_of_and_values_are_422(client: TestClient) -> None:
    doc = load_document("dax_sepp_2002")
    bad_date = client.post(
        BASE,
        json={"name": "d", "sheet_json": {**doc, "as_of_date": "notadate"}},
        headers=HA,
    )
    assert bad_date.status_code == 422, bad_date.text
    sheet = json.loads(json.dumps(doc["sheet"]))
    sheet["quotes"][2]["call_bid"] = -4.0
    bad_bid = client.post(
        BASE, json={"name": "b", "sheet_json": {**doc, "sheet": sheet}}, headers=HA
    )
    assert bad_bid.status_code == 422
    assert bad_bid.json()["details"][0]["line"] == 3
    sheet = json.loads(json.dumps(doc["sheet"]))
    sheet["quotes"][0]["expiry"] = "tomorrow"
    parse = client.post(
        "/v1/option-quotes/sheet/parse",
        json={"sheet": {**doc, "sheet": sheet}, "min_days_to_expiry": 1},
        headers=HA,
    )
    assert parse.status_code == 422, parse.text


def test_csv_with_an_overlong_field_is_422(client: TestClient) -> None:
    resp = client.post(
        BASE, json={"name": "long", "csv": CSV + '"' + "x" * 200_000 + '"\n'}, headers=HA
    )
    assert resp.status_code == 422, resp.text


def test_export_of_a_non_latin_name(client: TestClient) -> None:
    created = client.post(BASE, json={"name": "日本 sheet", "csv": CSV}, headers=HA).json()
    resp = client.get(f"{BASE}/{created['id']}/export", headers=HA)
    assert resp.status_code == 200, resp.text
    disposition = resp.headers["content-disposition"]
    assert "filename*=UTF-8''" in disposition
    assert "%E6%97%A5" in disposition


# ---------------------------------------------------------------------------
# Swaption quote cubes (kind swaption_cube)
# ---------------------------------------------------------------------------

_Y = [{"n": 1, "unit": "Years"}, {"n": 5, "unit": "Years"}]


def _cube(**over: Any) -> dict[str, Any]:
    cube: dict[str, Any] = {
        "as_of_date": "2025-01-15",
        "swap_index_id": "EUR_SWAP_6M",
        "volatility_type": "Normal",
        "expiries": _Y,
        "tenors": [{"n": 10, "unit": "Years"}],
        "strikes": [-0.005, 0.0, 0.005],
        "vols": [[[0.0084, 0.0080, 0.0083]], [[0.0079, None, 0.0078]]],
    }
    cube.update(over)
    return cube


def test_cube_create_summary_sheet_body_and_list_filter(client: TestClient, store: Store) -> None:
    resp = client.post(
        BASE,
        json={"name": "EUR cube", "kind": "swaption_cube", "currency": "EUR", "cube": _cube()},
        headers=HA,
    )
    assert resp.status_code == 201, resp.text
    s = resp.json()
    assert (s["kind"], s["underlying_id"], s["spot"], s["spot_from"]) == (
        "swaption_cube",
        "EUR_SWAP_6M",
        None,
        None,
    )
    assert (s["lines"], s["expiries"], s["strike_min"], s["strike_max"]) == (5, 2, -0.005, 0.005)
    assert s["as_of_date"] == "2025-01-15"
    assert s["currency"] == "EUR"
    assert s["provenance"]["source"] == "swaption cube entered by the user"
    row = store.rows[s["id"]]
    assert row["sheet"]["as_of_date"] == "2025-01-15"
    assert row["sheet"]["cube"]["vols"][1][0][1] is None
    got = client.get(f"{BASE}/{s['id']}/sheet", headers=HA)
    assert got.status_code == 200, got.text
    body = got.json()
    assert body["kind"] == "swaption_cube"
    assert body["cube"]["strikes"] == [-0.005, 0.0, 0.005]
    assert body["option_sheet"]["id"] == s["id"]
    assert got.headers["cache-control"] == "private, no-store"
    # The list filter by kind keeps cubes apart from equity sheets.
    _create_seed(client)
    cubes = client.get(f"{BASE}?kind=swaption_cube", headers=HA).json()["items"]
    assert [c["name"] for c in cubes] == ["EUR cube"]
    every = client.get(BASE, headers=HA).json()["items"]
    assert {c["kind"] for c in every} == {"swaption_cube", "synthetic"}


@pytest.mark.parametrize(
    ("body", "path"),
    [
        ({"kind": "swaption_cube"}, "cube"),
        ({"kind": "pasted", "cube": _cube()}, "kind"),
        ({"kind": "swaption_cube", "cube": _cube(vols=[[[0.008, 0.008, 0.008]]])}, "cube.vols"),
        ({"kind": "swaption_cube", "cube": _cube(strikes=[0.0, 0.0, 0.01])}, "cube.strikes[1]"),
        (
            {
                "kind": "swaption_cube",
                "cube": _cube(vols=[[[0.008, -0.1, 0.008]], [[0.008, 0.008, 0.008]]]),
            },
            "cube.vols[0][0][1]",
        ),
        (
            {
                "kind": "swaption_cube",
                "cube": _cube(vols=[[[None, None, None]], [[None, None, None]]]),
            },
            "cube.vols",
        ),
        (
            {"kind": "swaption_cube", "cube": _cube(volatility_type="ShiftedLognormal")},
            "cube.displacement",
        ),
        (
            {"kind": "swaption_cube", "cube": _cube(), "dividend_curve_id": CURVE_A},
            "dividend_curve_id",
        ),
    ],
)
def test_cube_refusals_name_the_path(client: TestClient, body: dict[str, Any], path: str) -> None:
    resp = client.post(BASE, json={"name": "bad", **body}, headers=HA)
    assert resp.status_code == 422, resp.text
    err = resp.json()
    assert err["code"] == "option_sheet_invalid"
    assert path in [d.get("path") for d in err.get("details") or []], err


def test_cube_with_a_discount_curve_ref_and_export_round_trip(client: TestClient) -> None:
    resp = client.post(
        BASE,
        json={
            "name": "cube with curve",
            "kind": "swaption_cube",
            "cube": _cube(),
            "discount_curve_id": CURVE_A,
        },
        headers=HA,
    )
    assert resp.status_code == 201, resp.text
    s = resp.json()
    assert s["discount_curve_id"] == CURVE_A
    exported = client.get(f"{BASE}/{s['id']}/export", headers=HA)
    assert exported.status_code == 200
    doc = exported.json()
    assert doc["_option_sheet"]["kind"] == "swaption_cube"
    assert doc["cube"] == client.get(f"{BASE}/{s['id']}/sheet", headers=HA).json()["cube"]
    again = client.post(
        BASE, json={"name": "cube copy", "kind": "swaption_cube", "cube": doc["cube"]}, headers=HA
    )
    assert again.status_code == 201, again.text
