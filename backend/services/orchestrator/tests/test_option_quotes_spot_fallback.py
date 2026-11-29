"""Sheet spot fallback: given > file bid/ask mid > stored index close > 422.

SYNTHETIC data only: the engine's generated NDX-like sheet exploded into
vendor end-of-day file rows (see ``test_option_quotes``) with the underlying bid/ask
zeroed the way the licensed file ships them for ^NDX / ^RUT / ^DJX, and an
invented close served by a stub MD client. No licensed row is used.
"""

from __future__ import annotations

from datetime import UTC, date, datetime
from decimal import Decimal
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient

from quantra_common.auth.context import ApiKeyRecord
from quantra_common.md_client import MdClient, MdClientConfig
from quantra_common.md_client.errors import MdTransportError
from quantra_common.settings import Environment, LogLevel
from quantra_common.types.market_data import ResolvedQuote
from quantra_orchestrator.api import option_quotes as oq_api
from quantra_orchestrator.app import create_app
from quantra_orchestrator.md.cache import TtlBoundedQuoteCache
from quantra_orchestrator.md.index_closes import (
    DEFAULT_SPOT_INDEX_SERIES,
    IndexCloseUnavailableError,
    backfill_command,
    resolve_index_close,
    spot_index_series,
)
from quantra_orchestrator.md.option_quotes import SpotUnavailableError, build_sheet
from quantra_orchestrator.settings import OrchestratorSettings

from .test_option_quotes import _eod_rows, _synthetic_sheet

API_KEY = "key-spot"
H = {"X-API-Key": API_KEY}
DAY = date(2026, 9, 30)
NDX_SERIES = "USD.EQ.INDEX.NDX.1D.LEVEL"
CLOSE = 24123.45  # invented
_HEADER = list(oq_api._SHEET_COLUMNS)


class _Md(MdClient):
    """Serves ``{canonical_id: (value, stored_on)}``; latest-on-or-before semantics."""

    def __init__(self, values: dict[str, tuple[float, date]] | None = None) -> None:
        config = MdClientConfig(base_url="http://stub", timeout_s=1.0, max_retries=0)
        super().__init__(config, client=httpx.AsyncClient(base_url="http://stub"))
        self.values = values or {}
        self.calls: list[tuple[list[str], Any]] = []
        self.fail = False

    async def resolve_quotes(
        self, canonical_ids: list[str], as_of: Any, *, snapshot_version: str | None = None
    ) -> list[ResolvedQuote]:
        self.calls.append((list(canonical_ids), as_of))
        if self.fail:
            raise MdTransportError("stub down")
        out = []
        for cid in canonical_ids:
            hit = self.values.get(cid)
            if hit is None or hit[1] > as_of:
                out.append(ResolvedQuote(canonical_id=cid, found=False))
                continue
            value, stored_on = hit
            out.append(
                ResolvedQuote(
                    canonical_id=cid,
                    found=True,
                    is_exact=stored_on == as_of,
                    resolved_as_of=datetime(
                        stored_on.year, stored_on.month, stored_on.day, tzinfo=UTC
                    ),
                    value=value,
                    source="index_closes",
                )
            )
        return out


def _rows(*, bid: str | None = "0", ask: str | None = "0") -> list[dict[str, Any]]:
    rows = _eod_rows(_synthetic_sheet())
    for r in rows:
        r["underlying_bid_eod"] = Decimal(bid) if bid is not None else None
        r["underlying_ask_eod"] = Decimal(ask) if ask is not None else None
    return rows


# ---------------------------------------------------------------------------
# Units
# ---------------------------------------------------------------------------


def test_zero_underlying_bid_ask_is_no_spot() -> None:
    with pytest.raises(SpotUnavailableError, match="give spot"):
        build_sheet(_rows(), _HEADER)


def test_one_sided_underlying_quote_is_no_mid() -> None:
    with pytest.raises(SpotUnavailableError):
        build_sheet(_rows(bid="0", ask="24001"), _HEADER)


def test_given_spot_is_labelled_given_or_the_callers_label() -> None:
    built = build_sheet(_rows(), _HEADER, spot=100.0)
    assert built.source["spot_from"] == "given"
    built = build_sheet(_rows(), _HEADER, spot=100.0, spot_from="index_close:X@2026-09-30")
    assert built.source["spot_from"] == "index_close:X@2026-09-30"


def test_series_map_defaults_and_override() -> None:
    assert spot_index_series(None) == dict(DEFAULT_SPOT_INDEX_SERIES)
    assert DEFAULT_SPOT_INDEX_SERIES["^NDX"] == NDX_SERIES
    assert DEFAULT_SPOT_INDEX_SERIES["^RUT"] == "USD.EQ.INDEX.RTY.1D.LEVEL"
    assert DEFAULT_SPOT_INDEX_SERIES["^DJX"] == "USD.EQ.INDEX.DJX.1D.LEVEL"
    merged = spot_index_series('{"^NDX": "USD.EQ.INDEX.SYN.1D.LEVEL", "^DJX": "", "^XYZ": "A.B"}')
    assert merged["^NDX"] == "USD.EQ.INDEX.SYN.1D.LEVEL"
    assert "^DJX" not in merged
    assert merged["^XYZ"] == "A.B"
    with pytest.raises(ValueError, match="JSON object"):
        spot_index_series("[1]")


async def test_resolve_index_close_exact_date_only() -> None:
    md = _Md({NDX_SERIES: (CLOSE, DAY)})
    got = await resolve_index_close(
        md, underlying="^NDX", quote_date=DAY, series_map=DEFAULT_SPOT_INDEX_SERIES
    )
    assert got.value == CLOSE
    assert got.label == f"index_close:{NDX_SERIES}@2026-09-30"

    stale = _Md({NDX_SERIES: (CLOSE, date(2026, 9, 29))})
    with pytest.raises(IndexCloseUnavailableError) as info:
        await resolve_index_close(
            stale, underlying="^NDX", quote_date=DAY, series_map=DEFAULT_SPOT_INDEX_SERIES
        )
    assert "latest stored close is 24123.45 on 2026-09-29" in str(info.value)
    assert info.value.details["latest_stored"] == "2026-09-29"


async def test_resolve_index_close_unmapped_and_unconfigured() -> None:
    with pytest.raises(IndexCloseUnavailableError, match="no index-close series is configured"):
        await resolve_index_close(_Md(), underlying="^ZZZ", quote_date=DAY, series_map={})
    with pytest.raises(IndexCloseUnavailableError, match="market-data service is not configured"):
        await resolve_index_close(
            None, underlying="^NDX", quote_date=DAY, series_map=DEFAULT_SPOT_INDEX_SERIES
        )


async def test_a_miss_does_not_outlive_the_backfill() -> None:
    # Real MdClient + the orchestrator's TTL cache: the first lookup misses
    # (nothing stored), the backfill lands, the retry must see the close
    # instead of the cached miss.
    stored: dict[str, float] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        items = []
        for cid in httpx.Response(200, content=request.read()).json()["canonical_ids"]:
            if cid in stored:
                items.append(
                    {
                        "canonical_id": cid,
                        "found": True,
                        "is_exact": True,
                        "resolved_as_of": "2026-09-30T00:00:00+00:00",
                        "value": stored[cid],
                    }
                )
            else:
                items.append({"canonical_id": cid, "found": False})
        return httpx.Response(200, json={"items": items})

    cache = TtlBoundedQuoteCache(max_entries=16, ttl_s=300.0)
    config = MdClientConfig(base_url="http://stub", timeout_s=1.0, max_retries=0)
    transport = httpx.AsyncClient(base_url="http://stub", transport=httpx.MockTransport(handler))
    md = MdClient(config, cache=cache, client=transport)
    kwargs: dict[str, Any] = {
        "underlying": "^NDX",
        "quote_date": DAY,
        "series_map": DEFAULT_SPOT_INDEX_SERIES,
        "cache": cache,
    }
    with pytest.raises(IndexCloseUnavailableError):
        await resolve_index_close(md, **kwargs)
    assert len(cache) == 0
    stored[NDX_SERIES] = CLOSE
    got = await resolve_index_close(md, **kwargs)
    assert got.value == CLOSE
    await transport.aclose()


def test_backfill_command_names_the_date() -> None:
    assert backfill_command(DAY) == (
        "quantra-md-ingester backfill --source index_closes "
        "--start-date 2026-09-30 --as-of 2026-09-30"
    )


# ---------------------------------------------------------------------------
# Route
# ---------------------------------------------------------------------------


def _client(md: MdClient | None, settings_json: str | None = None) -> TestClient:
    async def _lookup(key: str) -> ApiKeyRecord | None:
        if key != API_KEY:
            return None
        return ApiKeyRecord(
            api_key_id="ak-spot",
            owner_uid="user-spot",
            name="S",
            email="s@example.com",
            tier="free",
            active=True,
        )

    kwargs: dict[str, Any] = {}
    if md is not None:
        kwargs["md_client"] = md
    app = create_app(
        OrchestratorSettings(
            env=Environment.DEV,
            log_level=LogLevel.WARNING,
            build_sha="t",
            option_spot_index_series=settings_json,
        ),
        api_key_lookup=_lookup,
        **kwargs,
    )
    return TestClient(app, raise_server_exceptions=False)


def _get_sheet(
    monkeypatch: pytest.MonkeyPatch,
    md: MdClient | None,
    rows: list[dict[str, Any]],
    *,
    settings_json: str | None = None,
    **params: Any,
) -> httpx.Response:
    async def fake_rows(
        _engine: object, **_kw: Any
    ) -> tuple[list[dict[str, Any]], list[str], list[str]]:
        return rows, ["acme_eod_feed"], ["internal"]

    monkeypatch.setattr(oq_api, "read_sheet_rows", fake_rows)
    with _client(md, settings_json) as client:
        client.app.state.option_quotes_engine = object()  # type: ignore[attr-defined]
        if md is None:
            client.app.state.md_client = None  # type: ignore[attr-defined]
        resp: httpx.Response = client.get(
            "/v1/option-quotes/sheet",
            params={"underlying": "^NDX", "quote_date": DAY.isoformat(), **params},
            headers=H,
        )
        return resp


def test_route_uses_the_index_close_when_the_file_has_no_underlying(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    md = _Md({NDX_SERIES: (CLOSE, DAY)})
    resp = _get_sheet(monkeypatch, md, _rows())
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["spot"]["value"] == CLOSE
    assert body["source"]["spot_from"] == f"index_close:{NDX_SERIES}@2026-09-30"
    assert md.calls == [([NDX_SERIES], DAY)]


def test_route_prefers_the_file_mid_and_does_not_read_md(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    md = _Md({NDX_SERIES: (CLOSE, DAY)})
    resp = _get_sheet(monkeypatch, md, _rows(bid="23999", ask="24001"))
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["spot"]["value"] == 24000.0
    assert body["source"]["spot_from"] == "file_bid_ask_mid"
    assert md.calls == []


def test_route_prefers_a_given_spot(monkeypatch: pytest.MonkeyPatch) -> None:
    md = _Md({NDX_SERIES: (CLOSE, DAY)})
    resp = _get_sheet(monkeypatch, md, _rows(), spot=24500.0)
    assert resp.status_code == 200, resp.text
    assert resp.json()["spot"]["value"] == 24500.0
    assert resp.json()["source"]["spot_from"] == "given"
    assert md.calls == []


def test_route_422_names_the_series_and_the_backfill(monkeypatch: pytest.MonkeyPatch) -> None:
    resp = _get_sheet(monkeypatch, _Md(), _rows())
    assert resp.status_code == 422
    body = resp.json()
    assert body["code"] == "option_quotes_invalid"
    text = resp.text
    assert "licensed option file has no underlying price for ^NDX on 2026-09-30" in text
    assert f"no index close is stored for 2026-09-30 in {NDX_SERIES}" in text
    assert "quantra-md-ingester backfill --source index_closes --start-date 2026-09-30" in text


def test_route_series_map_is_configurable(monkeypatch: pytest.MonkeyPatch) -> None:
    md = _Md({"USD.EQ.INDEX.SYN.1D.LEVEL": (777.0, DAY)})
    resp = _get_sheet(
        monkeypatch, md, _rows(), settings_json='{"^NDX": "USD.EQ.INDEX.SYN.1D.LEVEL"}'
    )
    assert resp.status_code == 200, resp.text
    assert resp.json()["source"]["spot_from"] == "index_close:USD.EQ.INDEX.SYN.1D.LEVEL@2026-09-30"


def test_route_without_md_client_says_so(monkeypatch: pytest.MonkeyPatch) -> None:
    resp = _get_sheet(monkeypatch, None, _rows())
    assert resp.status_code == 422
    assert "market-data service is not configured" in resp.text


def test_route_md_outage_is_not_a_422(monkeypatch: pytest.MonkeyPatch) -> None:
    md = _Md()
    md.fail = True
    resp = _get_sheet(monkeypatch, md, _rows())
    assert resp.status_code == 502
    assert resp.json()["code"] == "md_unreachable"
