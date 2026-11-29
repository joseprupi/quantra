"""Host allowlist, cross-origin writes, body size and route concurrency."""

from __future__ import annotations

import asyncio
from collections.abc import Iterator
from typing import Any

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from quantra_common.settings import Environment, LogLevel
from quantra_orchestrator.app import create_app
from quantra_orchestrator.auth.request_guards import heavy_route_group, host_is_allowed
from quantra_orchestrator.settings import OrchestratorSettings


def _app(**overrides: Any) -> FastAPI:
    settings = OrchestratorSettings(
        env=Environment.DEV,
        log_level=LogLevel.WARNING,
        build_sha="t",
        dev_auth_bypass=True,
        **overrides,
    )
    app = create_app(settings)

    @app.post("/v1/__test__/echo")
    async def _echo(payload: dict[str, Any]) -> dict[str, Any]:
        return {"keys": sorted(payload)}

    return app


@pytest.fixture
def client() -> Iterator[TestClient]:
    with TestClient(_app(), raise_server_exceptions=False) as c:
        yield c


@pytest.mark.parametrize(
    ("host", "allowed"),
    [
        ("localhost:8080", True),
        ("127.0.0.1:5173", True),
        ("[::1]:8080", True),
        ("192.0.2.10", True),
        ("orchestrator:8080", True),
        ("app.localhost", True),
        ("attacker.example:8080", False),
        ("quantra.example.com", True),
        (None, True),
    ],
)
def test_host_is_allowed(host: str | None, allowed: bool) -> None:
    assert host_is_allowed(host, frozenset({"quantra.example.com"})) is allowed


def test_rebinding_host_is_refused(client: TestClient) -> None:
    resp = client.get("/v1/version", headers={"Host": "attacker.example:8080"})
    assert resp.status_code == 403
    body = resp.json()
    assert body["code"] == "host_not_allowed"
    assert body["request_id"] == resp.headers["x-request-id"]
    assert client.get("/v1/version", headers={"Host": "localhost:8080"}).status_code == 200


def test_configured_host_is_accepted() -> None:
    with TestClient(_app(allowed_hosts="quantra.example.com"), raise_server_exceptions=False) as c:
        resp = c.get("/v1/version", headers={"Host": "quantra.example.com"})
    assert resp.status_code == 200


def test_cross_origin_write_is_refused(client: TestClient) -> None:
    resp = client.post(
        "/v1/__test__/echo",
        content=b'{"a": 1}',
        headers={"Origin": "http://evil.example", "Content-Type": "text/plain"},
    )
    assert resp.status_code == 403
    assert resp.json()["code"] == "cross_origin_refused"


def test_same_origin_write_and_reads_pass(client: TestClient) -> None:
    resp = client.post(
        "/v1/__test__/echo",
        json={"a": 1},
        headers={"Origin": "http://localhost:5173", "Host": "localhost:5173"},
    )
    assert resp.status_code == 200, resp.text
    # Reads are never refused for their origin; writes without an Origin
    # (curl, scripts) pass.
    assert client.get("/v1/version", headers={"Origin": "http://evil.example"}).status_code == 200
    assert client.post("/v1/__test__/echo", json={"a": 1}).status_code == 200


def test_trusted_origin_may_write() -> None:
    app = _app(trusted_origins="http://localhost:5173")
    with TestClient(app, raise_server_exceptions=False) as c:
        resp = c.post(
            "/v1/__test__/echo",
            json={"a": 1},
            headers={"Origin": "http://localhost:5173", "Host": "localhost:8080"},
        )
    assert resp.status_code == 200


def test_null_origin_is_refused(client: TestClient) -> None:
    resp = client.post("/v1/__test__/echo", json={"a": 1}, headers={"Origin": "null"})
    assert resp.status_code == 403


def test_body_size_limit() -> None:
    with TestClient(_app(max_request_body_bytes=2048), raise_server_exceptions=False) as c:
        resp = c.post("/v1/__test__/echo", json={"a": "x" * 5000})
        assert resp.status_code == 413
        assert resp.json()["code"] == "payload_too_large"
        assert c.post("/v1/__test__/echo", json={"a": "x"}).status_code == 200


def test_heavy_route_groups() -> None:
    assert heavy_route_group("POST", "/v1/calibrate-vol-surface") == "calibration"
    assert heavy_route_group("POST", "/v1/validate-vol-surface") == "calibration"
    assert heavy_route_group("POST", "/v1/option-sheets/generate") == "sheet generation"
    assert heavy_route_group("POST", "/v1/price/swap/ir") is None
    assert heavy_route_group("GET", "/v1/calibrate-vol-surface") is None


def test_concurrency_limit_answers_429() -> None:
    app = _app(heavy_route_concurrency=1)
    release = asyncio.Event()

    @app.post("/v1/calibrate-test")
    async def _slow() -> dict[str, str]:
        await release.wait()
        return {"ok": "yes"}

    async def _run() -> list[int]:
        import httpx  # noqa: PLC0415

        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://localhost") as c:
            first = asyncio.create_task(c.post("/v1/calibrate-test"))
            await asyncio.sleep(0.05)
            second = await c.post("/v1/calibrate-test")
            release.set()
            done = await first
            return [done.status_code, second.status_code, int(second.headers["retry-after"])]

    first, second, retry_after = asyncio.run(_run())
    assert first == 200
    assert second == 429
    assert retry_after > 0


def test_auth_mode_resolution() -> None:
    dev = Environment.DEV
    assert OrchestratorSettings(env=dev).auth_mode == "api_key"
    assert OrchestratorSettings(env=dev, dev_auth_bypass=True).auth_mode == "single_user"
    single = OrchestratorSettings(env=dev, auth_mode="single_user")
    assert single.dev_auth_bypass is True
    with pytest.raises(ValueError, match="contradicts"):
        OrchestratorSettings(env=dev, auth_mode="api_key", dev_auth_bypass=True)
    with pytest.raises(ValueError, match="was removed"):
        OrchestratorSettings(env=dev, auth_mode="token")  # type: ignore[arg-type]
    with pytest.raises(ValueError, match="forbidden"):
        OrchestratorSettings(env=Environment.PROD, auth_mode="single_user")
