"""Route tests: ``/v1/calibrate-implied-forwards``, ``/v1/calibrate-vol-surface``,
``/v1/validate-vol-surface``.

The engine is a recording stub answering with canned engine responses; the
assertions read the EXACT request bytes back with the engine schema
(``fb_json.decode``). Data: the engine's synthetic NDX-like sheet and the
engine's own responses on it (``fixtures/equity_vol``, all synthetic).
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient

from quantra_common.auth.context import ApiKeyRecord
from quantra_common.engine_client import EngineClient, EngineRpc, EngineRpcError, fb_json
from quantra_common.md_client import MdClient, MdClientConfig
from quantra_common.settings import Environment, LogLevel
from quantra_common.types.market_data import ResolvedQuote
from quantra_orchestrator.api import option_quotes as oq_api
from quantra_orchestrator.app import create_app
from quantra_orchestrator.settings import OrchestratorSettings

from .test_option_quotes import _eod_rows

FIX = Path(__file__).parent / "fixtures" / "equity_vol"
API_KEY = "key-eqvol"
H = {"X-API-Key": API_KEY}


def _load(name: str) -> dict[str, Any]:
    data: dict[str, Any] = json.loads((FIX / name).read_text())
    return data


REQUEST = _load("synthetic_ndx_like_forwards_request.json")
FORWARDS = _load("synthetic_ndx_like_forwards_response.json")
SURFACE = _load("synthetic_ndx_like_svi_surface_response.json")
SPOT = REQUEST["pricing"]["quotes"][0]["value"]


def _discount_curve() -> dict[str, Any]:
    """The synthetic engine curve ``USD_OIS_SYN`` as an inline platform curve."""

    engine_curve = REQUEST["pricing"]["rates"]["curves"][0]
    return {
        "name": engine_curve["id"],
        "day_counter": engine_curve["day_counter"],
        "reference_date": engine_curve["reference_date"],
        "points": engine_curve["points"],
        "body": {
            "bootstrap_trait": engine_curve["bootstrap_trait"],
            "interpolator": engine_curve["interpolator"],
        },
    }


def _market(**extra: Any) -> dict[str, Any]:
    return {
        "sheet": REQUEST["sheet"],
        "as_of_date": REQUEST["pricing"]["as_of_date"],
        "spot": SPOT,
        "discounting_curve": _discount_curve(),
        **extra,
    }


class _Engine(EngineClient):
    def __init__(self, response: dict[str, Any] | None = None, *, raises: Exception | None = None):
        self.calls: list[tuple[EngineRpc, bytes]] = []
        self._response = response
        self._raises = raises

    async def call(self, rpc: EngineRpc, request_bytes: bytes) -> bytes:
        self.calls.append((rpc, request_bytes))
        if self._raises is not None:
            raise self._raises
        assert self._response is not None
        return fb_json.pack(fb_json.from_json(f"{rpc.value}Response", self._response))

    async def close(self) -> None:
        return None

    def request(self) -> dict[str, Any]:
        rpc, raw = self.calls[-1]
        return fb_json.decode(f"{rpc.value}Request", raw)


class _Md(MdClient):
    def __init__(self, values: dict[str, float] | None = None) -> None:
        config = MdClientConfig(base_url="http://stub", timeout_s=1.0, max_retries=0)
        super().__init__(config, client=httpx.AsyncClient(base_url="http://stub"))
        self._values = values or {}

    async def resolve_quotes(
        self, canonical_ids: list[str], as_of: Any, *, snapshot_version: str | None = None
    ) -> list[ResolvedQuote]:
        return [
            ResolvedQuote(
                canonical_id=cid,
                requested_as_of=as_of,
                resolved_as_of=as_of,
                found=True,
                is_exact=True,
                value=self._values[cid],
                source="synthetic",
                vendor_id="v",
            )
            for cid in canonical_ids
            if cid in self._values
        ]


def _client(engine: EngineClient, md: MdClient | None = None) -> TestClient:
    async def _lookup(key: str) -> ApiKeyRecord | None:
        if key != API_KEY:
            return None
        return ApiKeyRecord(
            api_key_id="ak",
            owner_uid="user-eqvol",
            name="EqVol",
            email="e@example.com",
            tier="free",
            active=True,
        )

    app = create_app(
        OrchestratorSettings(env=Environment.DEV, log_level=LogLevel.WARNING, build_sha="t"),
        api_key_lookup=_lookup,
        engine_client=engine,
        md_client=md or _Md(),
    )
    return TestClient(app, raise_server_exceptions=False)


def test_forwards_inline_sheet_builds_the_engine_market() -> None:
    engine = _Engine(FORWARDS)
    body = _market(filter={"max_relative_spread": 0.05, "min_quotes_per_expiry": 4})
    with _client(engine) as client:
        resp = client.post("/v1/calibrate-implied-forwards", json=body, headers=H)
    assert resp.status_code == 200, resp.text
    out = resp.json()
    [(rpc, _)] = engine.calls
    assert rpc is EngineRpc.CALIBRATE_IMPLIED_FORWARDS
    sent = engine.request()
    assert sent["sheet"] == REQUEST["sheet"]
    assert sent["discounting_curve"] == "USD_OIS_SYN"
    assert sent["dividend_curve_id"] == "NDX_SYN_DIV_IMPLIED"
    assert sent["filter"] == {"max_relative_spread": 0.05, "min_quotes_per_expiry": 4}
    pricing = sent["pricing"]
    assert pricing["as_of_date"] == "2026-09-30"
    assert pricing["quotes"] == [
        {"id": "NDX_SYN_SPOT", "kind": "Price", "value": SPOT, "quote_type": "Curve"}
    ]
    [underlying] = pricing["equity"]["equity_underlyings"]
    assert underlying == {
        "id": "NDX_SYN",
        "currency": "USD",
        "spot_quote_id": "NDX_SYN_SPOT",
        "dividend_yield_curve_id": "NDX_SYN_DIV_FLAT0",
    }
    curves = {c["id"]: c for c in pricing["rates"]["curves"]}
    assert set(curves) == {"USD_OIS_SYN", "NDX_SYN_DIV_FLAT0"}
    assert [p["point"]["zero_rate"] for p in curves["USD_OIS_SYN"]["points"]] == [
        p["point"]["zero_rate"] for p in REQUEST["pricing"]["rates"]["curves"][0]["points"]
    ]
    assert {p["point"]["zero_rate"] for p in curves["NDX_SYN_DIV_FLAT0"]["points"]} == {0.0}

    assert out["result"] == FORWARDS
    assert out["inputs"]["sheet"]["licensed"] is False
    assert out["inputs"]["spot"] == SPOT
    curve = out["dividend_curve"]
    assert curve["points"] == FORWARDS["dividend_curve_spec"]["points"]
    assert curve["body"]["bootstrap_trait"] == "InterpolatedZero"
    assert curve["body"]["provenance"]["kind"] == "implied_dividend_curve"


def test_forwards_from_the_table_and_a_spot_series(monkeypatch: pytest.MonkeyPatch) -> None:
    async def fake_rows(
        _engine: object, **_kw: Any
    ) -> tuple[list[dict[str, Any]], list[str], list[str]]:
        return _eod_rows(REQUEST["sheet"]), ["acme_eod_feed"], ["internal"]

    monkeypatch.setattr(oq_api, "read_sheet_rows", fake_rows)
    engine = _Engine(FORWARDS)
    body = {
        "sheet_ref": {"underlying": "^NDX", "quote_date": "2026-09-30", "underlying_id": "NDX_SYN"},
        "spot_quote_id": "SYN.SPOT.SERIES",
        "discounting_curve": _discount_curve(),
    }
    with _client(engine, _Md({"SYN.SPOT.SERIES": 24010.0})) as client:
        client.app.state.option_quotes_engine = object()  # type: ignore[attr-defined]
        resp = client.post("/v1/calibrate-implied-forwards", json=body, headers=H)
    assert resp.status_code == 200, resp.text
    inputs = resp.json()["inputs"]
    assert inputs["sheet"]["licensed"] is True
    assert inputs["sheet"]["license"] == "internal use"
    assert inputs["spot"] == 24010.0
    assert inputs["spot_from"] == "market data SYN.SPOT.SERIES"
    sent = engine.request()
    assert sent["sheet"]["quotes"] == REQUEST["sheet"]["quotes"]
    assert sent["pricing"]["quotes"][0]["value"] == 24010.0


def test_sheet_ref_without_the_table_is_503() -> None:
    body = {
        "sheet_ref": {"underlying": "^NDX", "quote_date": "2026-09-30"},
        "discounting_curve": _discount_curve(),
    }
    with _client(_Engine(FORWARDS)) as client:
        resp = client.post("/v1/calibrate-implied-forwards", json=body, headers=H)
    assert resp.status_code == 503
    assert resp.json()["code"] == "option_quotes_unavailable"


def test_calibrate_surface_passes_engine_blocks_and_returns_save_bodies() -> None:
    engine = _Engine(SURFACE)
    body = _market(
        method="SviPerExpiry",
        forwards=FORWARDS["expiries"],
        output_grid={
            "strikes_as_moneyness": [0.8, 1.0, 1.2],
            "expiries": [{"n": 16, "unit": "Days"}],
        },
        svi={"enforce_butterfly": True, "enforce_calendar": False},
        vol_surface_id="NDX_SYN_VOL",
    )
    with _client(engine) as client:
        resp = client.post("/v1/calibrate-vol-surface", json=body, headers=H)
    assert resp.status_code == 200, resp.text
    sent = engine.request()
    assert sent["method"] == "SviPerExpiry"
    assert sent["vol_surface_id"] == "NDX_SYN_VOL"
    assert sent["forwards"] == FORWARDS["expiries"]
    assert sent["output_grid"]["expiries"] == [{"n": 16, "unit": "Days"}]
    assert sent["svi"] == {"enforce_butterfly": True, "enforce_calendar": False}
    assert "ssvi" not in sent

    out = resp.json()
    assert out["result"] == SURFACE
    kinds = [s["kind"] for s in out["save"]]
    assert kinds == ["BlackVolSpec", "SviVolSpec"]
    grid, svi = out["save"]
    assert {k: v for k, v in svi["payload"].items() if k != "provenance"} == (
        SURFACE["vol_surface_spec_svi"]["payload"]
    )
    prov = svi["payload"]["provenance"]
    assert prov["method"] == "SviPerExpiry"
    assert prov["engine_vol_surface_id"] == "NDX_SYN_VOL"
    assert prov["arbitrage_free"] == SURFACE["arbitrage_free_svi"]
    assert prov["licensed"] is False
    assert grid["payload"]["base"]["shape"] == "SmileCube3D"


# --- engine 0.16.11: eSSVI default, one quote weighting ----------------------


def test_calibrate_surface_defaults_to_essvi() -> None:
    engine = _Engine(SURFACE)
    with _client(engine) as client:
        resp = client.post("/v1/calibrate-vol-surface", json=_market(), headers=H)
    assert resp.status_code == 200, resp.text
    assert engine.request()["method"] == "Ssvi"
    assert "deprecations" not in resp.json()


def test_calibrate_surface_passes_the_top_level_weighting() -> None:
    engine = _Engine(SURFACE)
    body = _market(method="SviPerExpiry", weighting="BidAsk")
    with _client(engine) as client:
        resp = client.post("/v1/calibrate-vol-surface", json=body, headers=H)
    assert resp.status_code == 200, resp.text
    sent = engine.request()
    assert sent["weighting"] == "BidAsk"
    assert "ssvi" not in sent


def test_deprecated_ssvi_weighting_moves_to_the_top_level() -> None:
    engine = _Engine(SURFACE)
    body = _market(ssvi={"weighting": "Uniform", "max_abs_log_moneyness": 0.8})
    with _client(engine) as client:
        resp = client.post("/v1/calibrate-vol-surface", json=body, headers=H)
    assert resp.status_code == 200, resp.text
    sent = engine.request()
    assert sent["weighting"] == "Uniform"
    assert sent["ssvi"] == {"max_abs_log_moneyness": 0.8}
    [note] = resp.json()["deprecations"]
    assert "ssvi.weighting is deprecated" in note


def test_deprecated_ssvi_weighting_alone_sends_no_ssvi_block() -> None:
    engine = _Engine(SURFACE)
    with _client(engine) as client:
        resp = client.post(
            "/v1/calibrate-vol-surface", json=_market(ssvi={"weighting": "Vega"}), headers=H
        )
    assert resp.status_code == 200, resp.text
    sent = engine.request()
    assert sent["weighting"] == "Vega"
    assert "ssvi" not in sent


@pytest.mark.parametrize(
    "extra",
    [
        {"ssvi": {"weighting": "Uniform"}, "weighting": "BidAsk"},
        {"ssvi": {"weighting": "Heavy"}},
        {"weighting": "Heavy"},
    ],
)
def test_bad_or_conflicting_weighting_is_422(extra: dict[str, Any]) -> None:
    engine = _Engine(SURFACE)
    with _client(engine) as client:
        resp = client.post("/v1/calibrate-vol-surface", json=_market(**extra), headers=H)
    assert resp.status_code == 422, resp.text
    assert engine.calls == []


@pytest.mark.parametrize(
    ("extra", "path"),
    [
        ({"filter": {"bogus": 1}}, "filter.bogus"),
        (
            {"output_grid": {"expiries": [{"n": 1, "unit": "Fortnights"}]}},
            "output_grid.expiries[0].unit",
        ),
        ({"svi": {"enforce_butterfly": "yes"}}, "svi.enforce_butterfly"),
    ],
)
def test_bad_engine_block_is_a_typed_422(extra: dict[str, Any], path: str) -> None:
    engine = _Engine(SURFACE)
    with _client(engine) as client:
        resp = client.post("/v1/calibrate-vol-surface", json=_market(**extra), headers=H)
    assert resp.status_code == 422
    body = resp.json()
    assert body["code"] == "equity_vol_invalid_request"
    assert body["details"][0]["path"] == path
    assert engine.calls == []


def test_inline_sheet_needs_date_and_spot() -> None:
    with _client(_Engine(FORWARDS)) as client:
        no_date = _market()
        no_date.pop("as_of_date")
        assert (
            client.post("/v1/calibrate-implied-forwards", json=no_date, headers=H).status_code
            == 422
        )
        no_spot = _market()
        no_spot.pop("spot")
        assert (
            client.post("/v1/calibrate-implied-forwards", json=no_spot, headers=H).status_code
            == 422
        )


def test_engine_rejection_is_mapped() -> None:
    engine = _Engine(raises=EngineRpcError("bad", code="INVALID_ARGUMENT", details="option_style"))
    with _client(engine) as client:
        resp = client.post("/v1/calibrate-implied-forwards", json=_market(), headers=H)
    assert resp.status_code == 422
    assert resp.json()["code"] == "engine_invalid_request"


_VALIDATION: dict[str, Any] = {
    "inputs_echo": {
        "volatility_id": "inline-svi",
        "shape": "SviSlices",
        "underlying_id": "NDX_SYN",
        "discounting_curve": "USD_OIS_SYN",
        "dividend_curve": "NDX_SYN_DIV_IMPLIED",
        "forwards_source": "request",
        "sheet_id": "NDX_SYN",
        "filter": {"max_relative_spread": 0.05},
        "checks": {"fit": True, "arbitrage": False, "simulation": False},
        "moneyness_edges": [0.9, 1.1],
        "maturity_edges": [0.5, 1.0],
    },
    "expiries": [],
    "fit": {
        "quotes": [],
        "bands": [],
        "atm_error_per_expiry": [],
        "verdict": "pass",
        "count": 10,
        "inside": 10,
        "rms_vol_error": 0.0,
    },
    "timing": {"total_milliseconds": 1.0},
}


def test_validate_inline_svi_payload_with_the_implied_dividend_curve() -> None:
    engine = _Engine(_VALIDATION)
    svi = SURFACE["vol_surface_spec_svi"]
    payload = {**svi["payload"], "provenance": {"method": "SviPerExpiry"}}
    body = _market(
        surface={"kind": "SviVolSpec", "payload": payload, "name": "inline-svi"},
        dividend_curve_spec=FORWARDS["dividend_curve_spec"],
        forwards=FORWARDS["expiries"],
        checks={"fit": True, "arbitrage": False},
        simulation={"paths": 512, "seed": 7, "steps_per_year": 52},
        bands={"moneyness": [0.9, 1.1], "maturities": [0.5, 1.0]},
    )
    with _client(engine) as client:
        resp = client.post("/v1/validate-vol-surface", json=body, headers=H)
    assert resp.status_code == 200, resp.text
    sent = engine.request()
    assert sent["volatility_id"] == "inline-svi"
    assert sent["underlying_id"] == "NDX_SYN"
    assert sent["quotes"] == REQUEST["sheet"]
    assert sent["checks"] == {"fit": True, "arbitrage": False}
    assert sent["simulation"] == {"paths": 512, "seed": 7, "steps_per_year": 52}
    [surface] = sent["pricing"]["volatility"]["vol_surfaces"]
    assert surface["payload_type"] == "SviVolSpec"
    assert surface["payload"] == svi["payload"]  # provenance stripped, presence kept
    curves = {c["id"] for c in sent["pricing"]["rates"]["curves"]}
    assert curves == {"USD_OIS_SYN", "NDX_SYN_DIV_IMPLIED"}
    underlying = sent["pricing"]["equity"]["equity_underlyings"][0]
    assert underlying["dividend_yield_curve_id"] == "NDX_SYN_DIV_IMPLIED"
    out = resp.json()
    assert out["result"] == _VALIDATION
    assert out["inputs"]["surface"]["provenance"] == {"method": "SviPerExpiry"}


def test_validate_grid_payload_and_bad_payload() -> None:
    engine = _Engine(_VALIDATION)
    grid = SURFACE["vol_surface_spec"]["payload"]
    with _client(engine) as client:
        ok = client.post(
            "/v1/validate-vol-surface",
            json=_market(surface={"kind": "BlackVolSpec", "payload": grid}),
            headers=H,
        )
        assert ok.status_code == 200, ok.text
        [surface] = engine.request()["pricing"]["volatility"]["vol_surfaces"]
        assert surface["payload"] == grid
        bad = client.post(
            "/v1/validate-vol-surface",
            json=_market(surface={"kind": "SviVolSpec", "payload": {"slices": [], "oops": 1}}),
            headers=H,
        )
        assert bad.status_code == 422
        assert bad.json()["code"] == "equity_vol_invalid_request"
        swaption = client.post(
            "/v1/validate-vol-surface",
            json=_market(surface={"kind": "SwaptionVolSpec", "payload": {}}),
            headers=H,
        )
        assert swaption.status_code == 422


def test_validate_forward_moneyness_svi_passes_through_and_bad_mode_is_422() -> None:
    """Engine 0.16.10: the fixed-moneyness reading reaches the engine as given."""
    engine = _Engine(_VALIDATION)
    svi = {
        **SURFACE["vol_surface_spec_svi"]["payload"],
        "time_interpolation": "LinearTotalVarianceForwardMoneyness",
        "spot": 99.5,
    }
    with _client(engine) as client:
        ok = client.post(
            "/v1/validate-vol-surface",
            json=_market(surface={"kind": "SviVolSpec", "payload": svi}),
            headers=H,
        )
        assert ok.status_code == 200, ok.text
        [surface] = engine.request()["pricing"]["volatility"]["vol_surfaces"]
        assert surface["payload"] == svi
        bad = client.post(
            "/v1/validate-vol-surface",
            json=_market(
                surface={"kind": "SviVolSpec", "payload": {**svi, "time_interpolation": "Nope"}}
            ),
            headers=H,
        )
    assert bad.status_code == 422
    body = bad.json()
    assert body["code"] == "equity_vol_invalid_request"
    assert "time_interpolation" in body["details"][0]["field"]
    assert len(engine.calls) == 1


def test_equity_option_prices_on_an_svi_surface() -> None:
    engine = _Engine({"options": [{"trade_id": "T", "npv": 1.25, "implied_volatility": 0.2}]})
    svi = SURFACE["vol_surface_spec_svi"]["payload"]
    dividend = FORWARDS["dividend_curve_spec"]
    body = {
        "equity_option": {
            "option": {"option_type": "Call", "strike": 24000.0, "expiry_date": "2027-03-19"}
        },
        "curves": [
            {**_discount_curve(), "role": "discount"},
            {
                "name": dividend["id"],
                "day_counter": dividend["day_counter"],
                "reference_date": dividend["reference_date"],
                "points": dividend["points"],
                "body": {"bootstrap_trait": "InterpolatedZero", "interpolator": "Linear"},
                "role": "dividend",
            },
        ],
        "vol_surface": {"kind": "SviVolSpec", "payload": {**svi, "provenance": {"m": 1}}},
        "spot": {"value": SPOT},
        "as_of": "2026-09-30",
    }
    app_client = _client(engine)
    app_client.app.state.app_ro_engine = object()  # type: ignore[attr-defined]
    with app_client as client:
        resp = client.post("/v1/price/equity-option", json=body, headers=H)
    assert resp.status_code == 200, resp.text
    [surface] = engine.request()["pricing"]["volatility"]["vol_surfaces"]
    assert surface["payload_type"] == "SviVolSpec"
    assert surface["payload"] == svi
    assert resp.json()["result"]["npv"] == 1.25


def test_vol_sampler_reads_an_svi_surface_without_a_swap_index() -> None:
    engine = _Engine({"results": [{"vol_id": "SVI", "n_expiries": 1, "vols": [0.2]}]})
    svi = SURFACE["vol_surface_spec_svi"]["payload"]
    body = {
        "pricing": {
            "as_of_date": "2026-09-30",
            "curves": [{**_discount_curve(), **_discount_curve()["body"]}],
            "vol_surfaces": [{"id": "SVI", "payload_type": "SviVolSpec", "payload": svi}],
        },
        "queries": [
            {
                "vol_id": "SVI",
                "surface_type": "EquityBlack",
                "expiry_grid": {
                    "grid_type": "TenorGrid",
                    "grid": {"tenors": [{"n": 1, "unit": "Years"}]},
                },
                "strike_grid": {"axis": "Absolute", "strikes": [24000.0]},
            }
        ],
    }
    with _client(engine) as client:
        resp = client.post("/v1/vol-surfaces/sample", json=body, headers=H)
    assert resp.status_code == 200, resp.text
    sent = engine.request()
    [query] = sent["queries"]
    assert "swap_index_id" not in query
    [surface] = sent["pricing"]["volatility"]["vol_surfaces"]
    assert surface["payload_type"] == "SviVolSpec"
    assert surface["payload"] == svi


_VALIDATION_WITH_GRID: dict[str, Any] = {
    **_VALIDATION,
    "inputs_echo": {
        **_VALIDATION["inputs_echo"],
        "checks": {"fit": True, "arbitrage": True, "simulation": False, "arbitrage_grid": True},
    },
    "fit": {
        **_VALIDATION["fit"],
        "quotes": [
            {
                "expiry": "2026-12-18",
                "time": 0.2164,
                "strike": 24000.0,
                "option_type": "Call",
                "bid": 410.0,
                "ask": 425.0,
                "mid": 417.5,
                "market_vol": 0.2101,
                "bid_vol": 0.2079,
                "ask_vol": 0.2123,
                "model_vol": 0.2100,
            },
            {
                # A zero bid has no implied vol: the engine leaves bid_vol absent.
                "expiry": "2026-12-18",
                "time": 0.2164,
                "strike": 32000.0,
                "option_type": "Call",
                "bid": 0.0,
                "ask": 0.4,
                "mid": 0.2,
                "market_vol": 0.3011,
                "ask_vol": 0.3203,
                "model_vol": 0.2995,
            },
        ],
    },
    "arbitrage": {
        "arbitrage_free": True,
        "local_vol_check": {
            "arbitrage_free": True,
            "times": 2,
            "strikes": 3,
            "points": 6,
            "refused": 1,
            "min_local_variance": 0.0289,
        },
        "violations": [],
        "verdict": "pass",
        "local_vol_grid": {
            "rows": [
                {
                    "time": 0.2162,
                    "strikes": [20000.0, 24000.0, 28000.0],
                    "local_vols": [0.25, 0.21, 0.17],
                    "refused": [],
                },
                {
                    "time": 0.2166,
                    "strikes": [19900.0, 24000.0, 28100.0],
                    "local_vols": [0.0, 0.21, 0.17],
                    "refused": [0],
                },
            ]
        },
        "clamp_edges": [
            # One side open: strike_max absent.
            {"scope": "PerExpiry", "expiry": "2026-12-18", "time": 0.2164, "strike_min": 12000.0},
            {
                "scope": "PerExpiry",
                "expiry": "2027-03-19",
                "time": 0.4658,
                "strike_min": 11000.0,
                "strike_max": 36000.0,
            },
        ],
    },
}


def test_validate_passes_arbitrage_grid_and_returns_the_new_fields_verbatim() -> None:
    engine = _Engine(_VALIDATION_WITH_GRID)
    grid = SURFACE["vol_surface_spec"]["payload"]
    checks = {"fit": True, "arbitrage": True, "arbitrage_grid": True}
    body = _market(surface={"kind": "BlackVolSpec", "payload": grid}, checks=checks)
    with _client(engine) as client:
        resp = client.post("/v1/validate-vol-surface", json=body, headers=H)
    assert resp.status_code == 200, resp.text
    assert engine.request()["checks"] == checks
    result = resp.json()["result"]
    assert result == _VALIDATION_WITH_GRID
    zero_bid = result["fit"]["quotes"][1]
    assert "bid_vol" not in zero_bid
    assert zero_bid["ask_vol"] == 0.3203
    assert "strike_max" not in result["arbitrage"]["clamp_edges"][0]
    assert result["arbitrage"]["local_vol_grid"]["rows"][1]["refused"] == [0]


def test_validate_without_arbitrage_grid_returns_no_grid() -> None:
    without: dict[str, Any] = {
        **_VALIDATION_WITH_GRID,
        "arbitrage": dict(_VALIDATION_WITH_GRID["arbitrage"]),
    }
    without["arbitrage"].pop("local_vol_grid")
    engine = _Engine(without)
    grid = SURFACE["vol_surface_spec"]["payload"]
    body = _market(surface={"kind": "BlackVolSpec", "payload": grid}, checks={"arbitrage": True})
    with _client(engine) as client:
        resp = client.post("/v1/validate-vol-surface", json=body, headers=H)
        bad = client.post(
            "/v1/validate-vol-surface",
            json=_market(
                surface={"kind": "BlackVolSpec", "payload": grid},
                checks={"arbitrage": True, "arbitrage_grid": "yes"},
            ),
            headers=H,
        )
    assert resp.status_code == 200, resp.text
    assert engine.request()["checks"] == {"arbitrage": True}
    arbitrage = resp.json()["result"]["arbitrage"]
    assert "local_vol_grid" not in arbitrage
    assert arbitrage["clamp_edges"] == without["arbitrage"]["clamp_edges"]
    assert bad.status_code == 422
    assert bad.json()["code"] == "equity_vol_invalid_request"


def test_forwards_from_the_table_fall_back_to_the_index_close(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # The licensed file ships 0 underlying bid/ask for ^NDX: the spot comes
    # from the stored index close at the quote date (invented value here).
    rows = _eod_rows(REQUEST["sheet"])
    for r in rows:
        r["underlying_bid_eod"] = r["underlying_ask_eod"] = 0

    async def fake_rows(
        _engine: object, **_kw: Any
    ) -> tuple[list[dict[str, Any]], list[str], list[str]]:
        return rows, ["acme_eod_feed"], ["internal"]

    monkeypatch.setattr(oq_api, "read_sheet_rows", fake_rows)
    engine = _Engine(FORWARDS)
    body = {
        "sheet_ref": {"underlying": "^NDX", "quote_date": "2026-09-30", "underlying_id": "NDX_SYN"},
        "discounting_curve": _discount_curve(),
    }
    with _client(engine, _Md({"USD.EQ.INDEX.NDX.1D.LEVEL": 24020.5})) as client:
        client.app.state.option_quotes_engine = object()  # type: ignore[attr-defined]
        resp = client.post("/v1/calibrate-implied-forwards", json=body, headers=H)
    assert resp.status_code == 200, resp.text
    inputs = resp.json()["inputs"]
    assert inputs["spot"] == 24020.5
    assert inputs["spot_from"] == "index_close:USD.EQ.INDEX.NDX.1D.LEVEL@2026-09-30"
    assert engine.request()["pricing"]["quotes"][0]["value"] == 24020.5
