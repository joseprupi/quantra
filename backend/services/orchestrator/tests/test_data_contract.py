"""Entity API contract: client mistakes are 4xx, versions, If-Match, deleted rows.

Uses the ``FakeEngine`` from conftest, so the assertions are about the
HTTP contract and the SQL the repository emits; the database-backed
behaviour is covered by the ``orchestrator_db`` suites and the live proof.
"""

from __future__ import annotations

import uuid
from collections.abc import Iterator
from datetime import UTC, datetime
from http import HTTPStatus
from typing import Any

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy.exc import DataError, IntegrityError

from quantra_common.auth.context import ApiKeyRecord
from quantra_common.settings import Environment, LogLevel
from quantra_orchestrator.app import create_app
from quantra_orchestrator.data.repository import parse_if_match
from quantra_orchestrator.data.routers import decode_change_reason
from quantra_orchestrator.settings import OrchestratorSettings

KEY = {"X-API-Key": "key-a"}
OWNER = "user-A"


@pytest.fixture
def app(fake_rw_engine: Any, fake_ro_engine: Any) -> Iterator[FastAPI]:
    async def _lookup(key: str) -> ApiKeyRecord | None:
        if key != "key-a":
            return None
        return ApiKeyRecord(
            api_key_id="ak",
            owner_uid=OWNER,
            name="A",
            email="a@example.com",
            tier="free",
            active=True,
        )

    instance = create_app(
        OrchestratorSettings(env=Environment.DEV, log_level=LogLevel.WARNING, build_sha="t"),
        api_key_lookup=_lookup,
        app_rw_engine=fake_rw_engine,
        app_ro_engine=fake_ro_engine,
    )
    yield instance
    instance.dependency_overrides.clear()


@pytest.fixture
def client(app: FastAPI) -> Iterator[TestClient]:
    with TestClient(app, raise_server_exceptions=False) as test_client:
        yield test_client


def _index_row(**overrides: Any) -> dict[str, Any]:
    now = datetime(2026, 1, 1, tzinfo=UTC)
    row: dict[str, Any] = {
        "id": str(uuid.uuid4()),
        "name": "SOFR",
        "kind": "Overnight",
        "currency": "USD",
        "calendar": None,
        "day_counter": None,
        "body": {},
        "created_at": now,
        "updated_at": now,
        "deleted_at": None,
    }
    row.update(overrides)
    return row


class _PgError(Exception):
    def __init__(self, sqlstate: str, constraint: str | None = None) -> None:
        super().__init__(f"pg error {sqlstate}")
        self.sqlstate = sqlstate
        self.constraint_name = constraint


# ---------------------------------------------------------------------------
# Validation mirrors the database checks
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("path", "body"),
    [
        ("/v1/curves", {"name": "   "}),
        ("/v1/indices", {"name": "x", "kind": "Banana"}),
        ("/v1/vol-surfaces", {"name": "x", "kind": "Nope"}),
        ("/v1/credit-curves", {"name": "x", "source": "banana", "recovery_rate": 0.4}),
        ("/v1/credit-curves", {"name": "x", "source": "flat", "recovery_rate": 0.123456}),
        ("/v1/curves", {"name": "a\u0000b"}),
        ("/v1/curve-sets", {"name": "x", "body": {"k": "a\u0000"}}),
        (
            "/v1/fx-spots",
            {
                "name": "x",
                "base_currency": "EUR",
                "quote_currency": "USD",
                "rate": 1.1,
                "spot_days": 99999999999,
                "settlement_calendars": ["TARGET"],
                "business_day_convention": "Following",
            },
        ),
    ],
)
def test_client_mistakes_on_create_are_422(
    client: TestClient, path: str, body: dict[str, Any]
) -> None:
    response = client.post(path, json=body, headers=KEY)
    assert response.status_code == HTTPStatus.UNPROCESSABLE_ENTITY, response.text
    payload = response.json()
    assert payload["code"] == "validation_error"
    assert payload["request_id"]


def test_nan_inside_json_column_is_422(client: TestClient) -> None:
    raw = '{"name": "x", "body": {"v": NaN}}'
    response = client.post(
        "/v1/curve-sets",
        content=raw,
        headers={**KEY, "Content-Type": "application/json"},
    )
    assert response.status_code == HTTPStatus.UNPROCESSABLE_ENTITY


@pytest.mark.parametrize("field", ["name", "body", "kind"])
def test_patch_null_on_not_null_column_is_422(client: TestClient, field: str) -> None:
    response = client.patch(f"/v1/indices/{uuid.uuid4()}", json={field: None}, headers=KEY)
    assert response.status_code == HTTPStatus.UNPROCESSABLE_ENTITY
    assert field in response.text


def test_name_is_trimmed_on_create(client: TestClient, fake_rw_engine: Any) -> None:
    fake_rw_engine.set_handler(
        lambda sql, params: (
            [_index_row(name=params["name"])] if "INSERT INTO app.indices" in sql else []
        )
    )
    response = client.post(
        "/v1/indices", json={"name": "  SOFR  ", "kind": "Overnight"}, headers=KEY
    )
    assert response.status_code == HTTPStatus.CREATED
    assert response.json()["name"] == "SOFR"


@pytest.mark.parametrize("content_type", ["text/plain", "application/x-www-form-urlencoded", None])
def test_non_json_body_is_422_not_500(client: TestClient, content_type: str | None) -> None:
    headers = dict(KEY)
    if content_type:
        headers["Content-Type"] = content_type
    response = client.post("/v1/curves", content=b'{"name": "x"}', headers=headers)
    assert response.status_code == HTTPStatus.UNPROCESSABLE_ENTITY, response.text
    assert response.json()["code"] == "validation_error"


# ---------------------------------------------------------------------------
# Database errors map to typed 4xx
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("exc", "status", "code"),
    [
        (
            IntegrityError("UPDATE", {}, _PgError("23514", "fx_spots_rate_xor_quote_id")),
            422,
            "constraint_violation",
        ),
        (IntegrityError("UPDATE", {}, _PgError("23502")), 422, "constraint_violation"),
        (DataError("UPDATE", {}, _PgError("22021")), 422, "invalid_value"),
        (DataError("UPDATE", {}, _PgError("22003")), 422, "invalid_value"),
        (
            IntegrityError("INSERT", {}, _PgError("23503", "fx_spots_owner_uid_fkey")),
            409,
            "user_not_provisioned",
        ),
    ],
)
def test_database_errors_are_typed(
    client: TestClient, fake_rw_engine: Any, exc: Exception, status: int, code: str
) -> None:
    def _raise(sql: str, _params: dict[str, Any]) -> list[dict[str, Any]]:
        if sql.startswith(("UPDATE", "INSERT INTO app.fx_spots")):
            raise exc
        return []

    fake_rw_engine.set_handler(_raise)
    response = client.patch(
        f"/v1/fx-spots/{uuid.uuid4()}", json={"quote_id": "EUR.FX.X"}, headers=KEY
    )
    assert response.status_code == status, response.text
    body = response.json()
    assert body["code"] == code
    assert body["request_id"] == response.headers["x-request-id"]


# ---------------------------------------------------------------------------
# Versions, ETag and If-Match
# ---------------------------------------------------------------------------


def test_read_returns_version_and_etag(client: TestClient, fake_ro_engine: Any) -> None:
    row = _index_row(version=3)
    fake_ro_engine.set_handler(lambda sql, _p: [row] if "FROM app.indices" in sql else [])
    response = client.get(f"/v1/indices/{row['id']}", headers=KEY)
    assert response.status_code == HTTPStatus.OK
    assert response.json()["version"] == 3
    assert response.headers["etag"] == '"3"'


def test_if_match_stale_version_is_412(
    client: TestClient, fake_rw_engine: Any, fake_ro_engine: Any
) -> None:
    row = _index_row()

    def _rw(sql: str, _params: dict[str, Any]) -> list[dict[str, Any]]:
        if "FOR UPDATE" in sql:
            return [{"id": row["id"]}]
        if "SELECT MAX(v.version_no) AS version_no" in sql:
            return [{"version_no": 5}]
        if sql.startswith("UPDATE"):
            return [row]
        return []

    fake_rw_engine.set_handler(_rw)
    response = client.patch(
        f"/v1/indices/{row['id']}",
        json={"name": "renamed"},
        headers={**KEY, "If-Match": '"4"'},
    )
    assert response.status_code == HTTPStatus.PRECONDITION_FAILED
    body = response.json()
    assert body["code"] == "version_mismatch"
    assert body["details"][0]["current_version"] == 5
    # The UPDATE never ran.
    assert not any(r.sql.startswith("UPDATE") for r in fake_rw_engine.recordings)


def test_if_match_current_version_writes(client: TestClient, fake_rw_engine: Any) -> None:
    row = _index_row(name="renamed")

    def _rw(sql: str, _params: dict[str, Any]) -> list[dict[str, Any]]:
        if "FOR UPDATE" in sql:
            return [{"id": row["id"]}]
        if "SELECT MAX(v.version_no) AS version_no" in sql:
            return [{"version_no": 4}]
        if sql.startswith("UPDATE"):
            return [row]
        if sql.startswith("INSERT INTO app.entity_versions"):
            return [{"version_no": 5}]
        return []

    fake_rw_engine.set_handler(_rw)
    response = client.patch(
        f"/v1/indices/{row['id']}",
        json={"name": "renamed"},
        headers={**KEY, "If-Match": 'W/"4"'},
    )
    assert response.status_code == HTTPStatus.OK, response.text
    assert response.json()["version"] == 5
    assert response.headers["etag"] == '"5"'


def test_malformed_if_match_is_422(client: TestClient) -> None:
    response = client.patch(
        f"/v1/indices/{uuid.uuid4()}", json={"name": "x"}, headers={**KEY, "If-Match": "abc"}
    )
    assert response.status_code == HTTPStatus.UNPROCESSABLE_ENTITY


@pytest.mark.parametrize(
    ("raw", "expected"),
    [(None, None), ("*", None), ("3", 3), ('"3"', 3), ('W/"12"', 12)],
)
def test_parse_if_match(raw: str | None, expected: int | None) -> None:
    assert parse_if_match(raw) == expected


# ---------------------------------------------------------------------------
# Lists: deleted rows, sort, exact has_more, one row per trade
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("query", "fragment", "absent"),
    [
        ("", "t.deleted_at IS NULL", "t.deleted_at IS NOT NULL"),
        ("?deleted=only", "t.deleted_at IS NOT NULL", None),
        ("?include_deleted=true", None, "t.deleted_at IS NULL"),
        ("?deleted=include", None, "t.deleted_at IS NULL"),
    ],
)
def test_list_deleted_visibility(
    client: TestClient, fake_ro_engine: Any, query: str, fragment: str | None, absent: str | None
) -> None:
    response = client.get(f"/v1/curves{query}", headers=KEY)
    assert response.status_code == HTTPStatus.OK
    sql = next(r.sql for r in fake_ro_engine.recordings if "FROM app.curves" in r.sql)
    if fragment:
        assert fragment in sql
    if absent:
        assert absent not in sql


def test_list_sort_and_summary(client: TestClient, fake_ro_engine: Any) -> None:
    response = client.get("/v1/curves?sort=-name&fields=summary", headers=KEY)
    assert response.status_code == HTTPStatus.OK
    sql = next(r.sql for r in fake_ro_engine.recordings if "FROM app.curves" in r.sql)
    assert "ORDER BY t.name DESC" in sql
    assert "t.points" not in sql.split("FROM app.curves")[0]


def test_list_bad_sort_is_422(client: TestClient) -> None:
    response = client.get("/v1/curves?sort=owner_uid", headers=KEY)
    assert response.status_code == HTTPStatus.UNPROCESSABLE_ENTITY


def test_has_more_is_exact(client: TestClient, fake_ro_engine: Any) -> None:
    rows = [_index_row(name=f"i{n}") for n in range(2)]
    fake_ro_engine.set_handler(
        lambda sql, p: rows[: p["limit"]] if "FROM app.indices" in sql else []
    )
    full_page = client.get("/v1/indices?limit=2", headers=KEY).json()
    assert len(full_page["items"]) == 2
    assert full_page["page"]["has_more"] is False
    partial = client.get("/v1/indices?limit=1", headers=KEY).json()
    assert partial["page"]["has_more"] is True


def test_product_list_hides_linked_graph_rows_by_default(
    client: TestClient, fake_ro_engine: Any
) -> None:
    # ``listed`` is kept by the database triggers (false for a save-graph row
    # a wrapper points at); test_trade_lists_db.py checks it on Postgres.
    client.get("/v1/swaps/ir", headers=KEY)
    sql = next(r.sql for r in fake_ro_engine.recordings if "FROM app.swaps_ir AS t" in r.sql)
    assert "t.listed" in sql
    fake_ro_engine.clear()
    client.get("/v1/swaps/ir?include_graph_rows=true", headers=KEY)
    sql = next(r.sql for r in fake_ro_engine.recordings if "FROM app.swaps_ir AS t" in r.sql)
    assert "t.listed" not in sql


# ---------------------------------------------------------------------------
# Restore of a product wrapper restores its graph row
# ---------------------------------------------------------------------------


def test_restore_wrapper_restores_graph_row(
    client: TestClient, fake_rw_engine: Any, fake_ro_engine: Any
) -> None:
    wrapper_id = str(uuid.uuid4())
    graph_id = str(uuid.uuid4())
    now = datetime(2026, 1, 1, tzinfo=UTC)
    wrapper = {
        "id": wrapper_id,
        "name": "local-1",
        "request": {"__wrapper__": True, "appId": graph_id, "name": "My swap"},
        "created_at": now,
        "updated_at": now,
        "deleted_at": now,
    }
    graph = {**wrapper, "id": graph_id, "name": "My swap", "request": {"kind": "vanilla"}}
    fake_ro_engine.set_handler(lambda sql, _p: [wrapper] if "FROM app.swaps_ir" in sql else [])

    def _rw(sql: str, params: dict[str, Any]) -> list[dict[str, Any]]:
        if sql.startswith("UPDATE app.swaps_ir") and "SET deleted_at = NULL" in sql:
            if params.get("app_id") == graph_id:
                return [{**graph, "deleted_at": None}]
            return [{**wrapper, "deleted_at": None}]
        if sql.startswith("SELECT name FROM app.swaps_ir"):
            return [{"name": "My swap"}]
        return []

    fake_rw_engine.set_handler(_rw)
    response = client.post(f"/v1/swaps/ir/{wrapper_id}:restore", headers=KEY)
    assert response.status_code == HTTPStatus.OK, response.text
    restores = [r for r in fake_rw_engine.recordings if r.sql.startswith("UPDATE app.swaps_ir")]
    assert any(r.params.get("app_id") == graph_id for r in restores)
    version_rows = [
        r for r in fake_rw_engine.recordings if r.sql.startswith("INSERT INTO app.entity_versions")
    ]
    assert {r.params["entity_id"] for r in version_rows} == {wrapper_id, graph_id}


# ---------------------------------------------------------------------------
# Change reasons and conflict text
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        (None, None),
        ("   ", None),
        ("fixed typo", "fixed typo"),
        ("prix%20corrig%C3%A9%20%E2%80%94%20%E6%97%A5%E6%9C%AC", "prix corrigé — 日本"),
        ("UTF-8''prix%20corrig%C3%A9", "prix corrigé"),
        # A raw UTF-8 header (curl) arrives Latin-1 decoded; it is repaired.
        ("prix corrigé — 日本".encode().decode("latin-1"), "prix corrigé — 日本"),
        ("50% off", "50% off"),
    ],
)
def test_decode_change_reason(raw: str | None, expected: str | None) -> None:
    assert decode_change_reason(raw) == expected


def test_change_reason_too_long_is_422(client: TestClient) -> None:
    response = client.delete(
        f"/v1/curves/{uuid.uuid4()}", headers={**KEY, "X-Change-Reason": "x" * 501}
    )
    assert response.status_code == HTTPStatus.UNPROCESSABLE_ENTITY


def test_change_reason_in_body_is_recorded_not_stored(
    client: TestClient, fake_rw_engine: Any
) -> None:
    captured: dict[str, Any] = {}

    def _rw(sql: str, params: dict[str, Any]) -> list[dict[str, Any]]:
        if sql.startswith("INSERT INTO app.indices"):
            captured["insert"] = params
            return [_index_row()]
        if sql.startswith("INSERT INTO app.entity_versions"):
            captured["version"] = params
        return []

    fake_rw_engine.set_handler(_rw)
    response = client.post(
        "/v1/indices",
        json={"name": "SOFR", "kind": "Overnight", "change_reason": "初回"},
        headers=KEY,
    )
    assert response.status_code == HTTPStatus.CREATED, response.text
    assert "change_reason" not in captured["insert"]
    assert captured["version"]["change_reason"] == "初回"


def test_name_conflict_message_fits_create(client: TestClient, fake_rw_engine: Any) -> None:
    def _rw(sql: str, _params: dict[str, Any]) -> list[dict[str, Any]]:
        if sql.startswith("INSERT INTO app.indices"):
            raise IntegrityError("INSERT", {}, Exception("uq_indices_owner_name_active"))
        return []

    fake_rw_engine.set_handler(_rw)
    response = client.post("/v1/indices", json={"name": "SOFR", "kind": "Overnight"}, headers=KEY)
    assert response.status_code == HTTPStatus.CONFLICT
    body = response.json()
    assert body["code"] == "name_conflict"
    assert "restore" not in body["error"].lower()
    assert body["details"][0]["operation"] == "create"
