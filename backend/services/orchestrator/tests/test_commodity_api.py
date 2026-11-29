"""Route tests for ``POST /v1/commodity-curves/build`` and ``POST /v1/price/swap/commodity``.

Same harness as the other pricing routes: ``TestClient`` over the real app, a
fake engine client answering per RPC with canned FlatBuffers (built from the
engine's JSON shape with ``fb_json``), ``FakeEngine`` for ``app_ro`` / ``app_rw``.
The numbers themselves are checked live against the engine (report).
"""

from __future__ import annotations

import copy
import json
import uuid
from collections.abc import Iterator
from datetime import UTC, date, datetime
from typing import Any, cast

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy.ext.asyncio import AsyncEngine

from quantra_common.auth.context import ApiKeyRecord
from quantra_common.auth.lookup import ApiKeyLookup
from quantra_common.engine_client import EngineClient, EngineRpc
from quantra_common.engine_client.errors import EngineRpcError
from quantra_common.engine_client.fb_json import decode, from_json, pack
from quantra_common.md_client import MdClient, MdClientConfig
from quantra_common.settings import Environment, LogLevel
from quantra_common.types.market_data import ResolvedQuote
from quantra_orchestrator.app import create_app
from quantra_orchestrator.commodities.schemas import CommodityCurveCreate, CommoditySwapCreate
from quantra_orchestrator.settings import OrchestratorSettings

from .conftest import FakeEngine

OWNER = "user-test"
API_KEY = "key-commodity"
DISC = uuid.UUID("aaaaaaaa-0000-0000-0000-0000000000c1")
CURVE = uuid.UUID("bbbbbbbb-0000-0000-0000-0000000000c1")
SPOT = uuid.UUID("cccccccc-0000-0000-0000-0000000000c1")
SWAP = uuid.UUID("dddddddd-0000-0000-0000-0000000000c1")
AS_OF = "2026-11-13"

CONTRACT: dict[str, Any] = {
    "id": "SYN_CL",
    "pricing_calendar": "WeekendsOnly",
    "months": [
        {"month": "2026-12", "last_trade_date": "2026-11-20", "price": 60.0},
        {"month": "2027-01", "last_trade_date": "2026-12-21"},
        {"month": "2027-02", "last_trade_date": "2027-01-20", "price": 61.0},
    ],
}
BUILT_CONTRACT: dict[str, Any] = copy.deepcopy(CONTRACT)
BUILT_CONTRACT["months"][1]["price"] = 60.5
REPORT: dict[str, Any] = {
    "status": "Unique",
    "unknowns": 2,
    "equations": 2,
    "rank": 2,
    "max_repricing_difference": 0.0,
    "months": [
        {"month": "2026-12", "price": 60.0, "source": "Quoted"},
        {"month": "2027-01", "price": 60.5, "source": "Interpolated"},
        {"month": "2027-02", "price": 61.0, "source": "Quoted"},
    ],
    "average_quotes": [],
}
DF_CURVE: dict[str, Any] = {
    "id": "USD_OIS",
    "currency": "USD",
    "reference_date": AS_OF,
    "day_counter": "Actual365Fixed",
    "interpolator": "LogLinear",
    "bootstrap_trait": "InterpolatedDiscount",
    "points": [
        {"point_type": "DiscountFactorPoint", "point": {"date": AS_OF, "discount_factor": 1.0}},
        {
            "point_type": "DiscountFactorPoint",
            "point": {"date": "2027-11-13", "discount_factor": 0.96},
        },
    ],
}


def _build_response(*, contract: dict[str, Any] | None = None) -> bytes:
    root = from_json(
        "BuildCommodityCurvesResponse",
        {"curves": [{"contract": contract or BUILT_CONTRACT, "report": REPORT}]},
    )
    return pack(root)


def _swap_response(
    *,
    builds: list[dict[str, Any]] | None = None,
    quote_deltas: list[dict[str, Any]] | None = None,
) -> bytes:
    """A priced swap with the .4 build summaries and quote deltas (SYN_CL built)."""

    root = from_json(
        "PriceCommoditySwapResponse",
        {
            "swaps": [
                {
                    "npv": 1234.5,
                    "fair_fixed_price": 60.42,
                    "legs": [{"npv": -100.0}, {"npv": 1334.5}],
                    "deltas": [{"contract_id": "SYN_CL", "month": "2027-01", "delta": 9876.5}],
                    "quote_deltas": quote_deltas
                    if quote_deltas is not None
                    else [{"curve_id": "SYN_CL", "month": "2026-12", "delta": 9876.5}],
                }
            ],
            "curve_builds": builds
            if builds is not None
            else [
                {
                    "id": "SYN_CL",
                    "status": "Unique",
                    "max_repricing_difference": 0.0,
                    "max_sensitivity": 1.0,
                }
            ],
        },
    )
    return pack(root)


class _FakeMd(MdClient):
    """Market data: ``values`` by canonical id (dated ``as_of``); anything else is a miss."""

    def __init__(
        self, values: dict[str, float] | None = None, labels: dict[str, str] | None = None
    ) -> None:
        super().__init__(
            MdClientConfig(base_url="http://stub", timeout_s=1.0, max_retries=0),
            client=httpx.AsyncClient(base_url="http://stub"),
        )
        self.values = dict(values or {})
        self.labels = dict(labels or {})
        self.calls: list[tuple[list[str], Any]] = []

    async def resolve_quotes(
        self, canonical_ids: list[str], as_of: Any, *, snapshot_version: str | None = None
    ) -> list[ResolvedQuote]:
        self.calls.append((list(canonical_ids), as_of))
        out: list[ResolvedQuote] = []
        for cid in canonical_ids:
            if cid in self.values:
                out.append(
                    ResolvedQuote(
                        canonical_id=cid,
                        found=True,
                        is_exact=True,
                        value=self.values[cid],
                        resolved_as_of=datetime(2026, 11, 13, tzinfo=UTC),
                        source="manual",
                        source_label=self.labels.get(cid),
                    )
                )
            else:
                out.append(ResolvedQuote(canonical_id=cid, found=False))
        return out


class _FakeEngineClient(EngineClient):
    def __init__(self, responses: dict[EngineRpc, bytes | Exception]) -> None:
        self.calls: list[tuple[EngineRpc, bytes]] = []
        self._responses = responses

    async def call(self, rpc: EngineRpc, request_bytes: bytes) -> bytes:
        self.calls.append((rpc, request_bytes))
        answer = self._responses[rpc]
        if isinstance(answer, Exception):
            raise answer
        return answer

    async def close(self) -> None:
        return None


@pytest.fixture
def client_factory(fake_ro_engine: FakeEngine, fake_rw_engine: FakeEngine) -> Iterator[Any]:
    record = ApiKeyRecord(
        api_key_id="ak",
        owner_uid=OWNER,
        name="t",
        email="t@example.com",
        tier="free",
        active=True,
    )

    async def _lookup(key: str) -> ApiKeyRecord | None:
        return record if key == API_KEY else None

    opened: list[TestClient] = []

    def _build(engine: EngineClient, handler: Any = None, md: MdClient | None = None) -> TestClient:
        fake_ro_engine.set_handler(handler or _ro_handler())
        app: FastAPI = create_app(
            OrchestratorSettings(env=Environment.DEV, log_level=LogLevel.WARNING, build_sha="t"),
            api_key_lookup=cast(ApiKeyLookup, _lookup),
            app_ro_engine=cast(AsyncEngine, fake_ro_engine),
            app_rw_engine=cast(AsyncEngine, fake_rw_engine),
            md_client=md or _FakeMd(),
            engine_client=engine,
        )
        tc = TestClient(app, raise_server_exceptions=False)
        tc.__enter__()
        opened.append(tc)
        return tc

    try:
        yield _build
    finally:
        for tc in opened:
            tc.__exit__(None, None, None)


H = {"X-API-Key": API_KEY}


def _curve_row(**overrides: Any) -> dict[str, Any]:
    row: dict[str, Any] = {
        "id": str(CURVE),
        "name": "SYN_CL stored",
        "currency": "USD",
        "unit": "bbl",
        "as_of_date": date(2026, 11, 13),
        "rule": None,
        "interpolation": "Linear",
        "extrapolate_flat": False,
        "contract": CONTRACT,
        "average_quotes": [],
        "created_at": "2026-11-17T00:00:00Z",
        "updated_at": "2026-11-17T00:00:00Z",
        "deleted_at": None,
    }
    row.update(overrides)
    return row


def _disc_row(currency: str = "USD") -> dict[str, Any]:
    return {
        "id": str(DISC),
        "name": "USD OIS",
        "currency": currency,
        "day_counter": "Actual365Fixed",
        "helper_kind": None,
        "reference_date": date(2026, 11, 13),
        "points": DF_CURVE["points"],
        "body": {"interpolator": "LogLinear", "bootstrap_trait": "InterpolatedDiscount"},
        "created_at": "2026-11-17T00:00:00Z",
        "updated_at": "2026-11-17T00:00:00Z",
        "deleted_at": None,
    }


def _leg(kind: str, pay: str) -> dict[str, Any]:
    price: dict[str, Any] = {"price": 60.0}
    if kind == "FuturesFloatingPrice":
        price = {"commodity_curve_id": str(CURVE), "nearby": 1, "roll_days_before_expiry": 0}
    return {
        "pay_receive": pay,
        "periods": {"start_date": "2026-12-01", "end_date": "2027-01-31", "frequency": "Monthly"},
        "quantity": {"value": 10000.0, "basis": "PerPeriod"},
        "price_type": kind,
        "price": price,
        "payment_calendar": "UnitedStatesSettlement",
        "payment_lag": 5,
        "payment_convention": "Following",
        "discount_curve_id": str(DISC),
    }


def _ro_handler(
    *, curve: dict[str, Any] | None = None, disc_currency: str = "USD", swap: bool = True
) -> Any:
    def _handler(sql: str, params: dict[str, Any]) -> list[dict[str, Any]]:
        rid = str(params.get("resource_id"))
        if "FROM app.commodity_curves" in sql and rid == str(CURVE):
            return [curve or _curve_row()]
        if "FROM app.curves" in sql and rid == str(DISC):
            return [_disc_row(disc_currency)]
        if "FROM app.commodity_swaps" in sql and rid == str(SWAP) and swap:
            return [
                {
                    "id": str(SWAP),
                    "name": "swap",
                    "leg1": _leg("CommodityFixedPrice", "Pay"),
                    "leg2": _leg("FuturesFloatingPrice", "Receive"),
                    "created_at": "2026-11-17T00:00:00Z",
                    "updated_at": "2026-11-17T00:00:00Z",
                    "deleted_at": None,
                }
            ]
        return []

    return _handler


# ---------------------------------------------------------------------------
# Build
# ---------------------------------------------------------------------------


def test_build_inline_returns_contract_and_report(client_factory: Any) -> None:
    engine = _FakeEngineClient({EngineRpc.BUILD_COMMODITY_CURVES: _build_response()})
    tc = client_factory(engine)
    body = {
        "commodity_curve": {
            "name": "inline",
            "currency": "USD",
            "unit": "bbl",
            "as_of_date": AS_OF,
            "contract": CONTRACT,
            "interpolation": "Linear",
        },
        "include_details": True,
    }
    resp = tc.post("/v1/commodity-curves/build", json=body, headers=H)
    assert resp.status_code == 200, resp.text
    out = resp.json()
    assert out["contract"]["months"][1]["price"] == 60.5
    assert out["report"]["status"] == "Unique"
    assert out["report"]["months"][1]["source"] == "Interpolated"
    assert out["currency"] == "USD"
    ((rpc, raw),) = engine.calls
    assert rpc is EngineRpc.BUILD_COMMODITY_CURVES
    sent = decode("BuildCommodityCurvesRequest", raw)
    assert sent["pricing"]["as_of_date"] == AS_OF
    assert sent["include_details"] is True
    assert sent["curves"][0]["interpolation"] == "Linear"
    assert "price" not in sent["curves"][0]["contract"]["months"][1]


def test_build_stored_resolves_the_quote_discount_curve(client_factory: Any) -> None:
    quote = {
        "price": 53.0,
        "periods": {"start_date": "2027-01-01", "end_date": "2027-02-28", "frequency": "Monthly"},
        "nearby": 1,
        "roll_days_before_expiry": 0,
        "quantity_basis": "PerPeriod",
        "payment_calendar": "UnitedStatesSettlement",
        "payment_lag": 5,
        "payment_convention": "Following",
        "discount_curve_id": str(DISC),
    }
    engine = _FakeEngineClient({EngineRpc.BUILD_COMMODITY_CURVES: _build_response()})
    tc = client_factory(engine, _ro_handler(curve=_curve_row(average_quotes=[quote])))
    resp = tc.post("/v1/commodity-curves/build", json={"commodity_curve_id": str(CURVE)}, headers=H)
    assert resp.status_code == 200, resp.text
    assert resp.json()["commodity_curve_id"] == str(CURVE)
    sent = decode("BuildCommodityCurvesRequest", engine.calls[0][1])
    assert sent["curves"][0]["average_quotes"][0]["discounting_curve"] == str(DISC)
    assert [c["id"] for c in sent["pricing"]["rates"]["curves"]] == [str(DISC)]


def test_build_stored_not_found(client_factory: Any) -> None:
    tc = client_factory(_FakeEngineClient({}))
    resp = tc.post(
        "/v1/commodity-curves/build", json={"commodity_curve_id": str(uuid.uuid4())}, headers=H
    )
    assert resp.status_code == 404
    assert resp.json()["code"] == "commodity_curve_not_found"


def test_build_refused_maps_the_engine_sentence(client_factory: Any) -> None:
    sentence = (
        "curves[0].rule is required: the quotes do not determine 2027-02, 2027-03 "
        "(3 months, 2 independent quotes); give Flat or Smooth"
    )
    error = EngineRpcError(
        f"engine RPC failed: INVALID_ARGUMENT ({sentence})",
        code="INVALID_ARGUMENT",
        details=sentence,
    )
    tc = client_factory(_FakeEngineClient({EngineRpc.BUILD_COMMODITY_CURVES: error}))
    resp = tc.post("/v1/commodity-curves/build", json={"commodity_curve_id": str(CURVE)}, headers=H)
    assert resp.status_code == 422
    body = resp.json()
    assert body["code"] == "commodity_curve_build_refused"
    assert body["error"] == sentence
    detail = body["details"][0]
    assert detail["source"] == "parsed"
    assert detail["reason"] == "RuleRequired"
    assert detail["field"] == "rule"
    assert detail["months"] == ["2027-02", "2027-03"]
    assert detail["commodity_curve_id"] == str(CURVE)


def test_build_refused_uses_engine_details_from_the_trailers(client_factory: Any) -> None:
    sentence = "curves[0].average_quotes[1]: conflicts with the other quotes: ..."
    error = EngineRpcError(
        "engine RPC failed",
        code="INVALID_ARGUMENT",
        details=sentence,
        trailers={
            "quantra-error-details-bin": (
                '{"reason": "QuoteConflict", "curve": 0, "average_quote": 1, '
                '"implied_value": 61.17, "quoted_value": 60.81, "gap": -0.36, '
                '"depends_on": [{"month": "2027-01"}]}'
            )
        },
    )
    tc = client_factory(_FakeEngineClient({EngineRpc.BUILD_COMMODITY_CURVES: error}))
    resp = tc.post("/v1/commodity-curves/build", json={"commodity_curve_id": str(CURVE)}, headers=H)
    assert resp.status_code == 422
    detail = resp.json()["details"][0]
    assert detail["source"] == "engine"
    assert detail["reason"] == "QuoteConflict"
    assert detail["field"] == "average_quotes[1]"
    assert detail["implied_value"] == 61.17


def test_build_engine_not_found_is_a_404(client_factory: Any) -> None:
    sentence = "curves[0].average_quotes[2].discounting_curve: discounting curve not found: X"
    error = EngineRpcError("x", code="NOT_FOUND", details=sentence)
    tc = client_factory(_FakeEngineClient({EngineRpc.BUILD_COMMODITY_CURVES: error}))
    resp = tc.post("/v1/commodity-curves/build", json={"commodity_curve_id": str(CURVE)}, headers=H)
    assert resp.status_code == 404
    assert resp.json()["code"] == "commodity_curve_build_not_found"
    assert resp.json()["details"][0]["reason"] == "NotFound"


# ---------------------------------------------------------------------------
# Swap pricing
# ---------------------------------------------------------------------------


def test_price_stored_swap_builds_in_the_pricing_call(client_factory: Any) -> None:
    engine = _FakeEngineClient({EngineRpc.PRICE_COMMODITY_SWAP: _swap_response()})
    tc = client_factory(engine)
    resp = tc.post(
        "/v1/price/swap/commodity",
        json={"commodity_swap_id": str(SWAP), "as_of": AS_OF, "include_flows": True},
        headers=H,
    )
    assert resp.status_code == 200, resp.text
    out = resp.json()
    assert out["result"]["npv"] == 1234.5
    assert out["result"]["fair_fixed_price"] == 60.42
    assert out["result"]["deltas"][0]["month"] == "2027-01"
    assert out["commodity_curves"][0]["report"]["status"] == "Unique"
    assert out["commodity_curves"][0]["report"]["max_sensitivity"] == 1.0
    assert out["commodity_curves"][0]["commodity_curve_id"] == str(CURVE)
    assert out["discount_curves"][0]["curve_id"] == str(DISC)
    # ONE engine call: the curve is built inside the pricing request (engine .4).
    assert [rpc for rpc, _ in engine.calls] == [EngineRpc.PRICE_COMMODITY_SWAP]
    assert out["curve_builds"] == [
        {
            "id": "SYN_CL",
            "kind": "commodity_curve",
            "name": out["commodity_curves"][0]["name"],
            "commodity_curve_id": str(CURVE),
            "role": "leg",
            "status": "Unique",
            "max_repricing_difference": 0.0,
            "max_sensitivity": 1.0,
        }
    ]
    qd = out["result"]["quote_deltas"][0]
    assert qd["curve_id"] == "SYN_CL"
    assert qd["kind"] == "commodity_curve"
    assert qd["commodity_curve_id"] == str(CURVE)
    assert qd["field"] == "contract.months[0]"
    sent = decode("PriceCommoditySwapRequest", engine.calls[0][1])
    # The stored quotes go to the engine as a build entry, no finished contract.
    assert "contracts" not in sent["pricing"]["commodity"]
    builds = sent["pricing"]["commodity"]["curve_builds"]
    assert [b["contract"]["id"] for b in builds] == ["SYN_CL"]
    assert "common_pricing" not in sent["swaps"][0]["commodity_swap"]
    leg2 = sent["swaps"][0]["commodity_swap"]["leg2"]
    assert leg2["price_type"] == "FuturesFloatingPrice"
    assert leg2["price"]["contract_id"] == "SYN_CL"
    assert leg2["discounting_curve"] == str(DISC)
    assert sent["include_flows"] is True


def test_price_curve_dated_another_day_is_as_of_mismatch(client_factory: Any) -> None:
    tc = client_factory(_FakeEngineClient({}))
    resp = tc.post(
        "/v1/price/swap/commodity",
        json={"commodity_swap_id": str(SWAP), "as_of": "2026-11-16"},
        headers=H,
    )
    assert resp.status_code == 422
    body = resp.json()
    assert body["code"] == "pricing_as_of_mismatch"
    assert body["details"][0]["reference_date"] == AS_OF


def test_price_currency_mismatch(client_factory: Any) -> None:
    tc = client_factory(_FakeEngineClient({}), _ro_handler(disc_currency="EUR"))
    resp = tc.post(
        "/v1/price/swap/commodity",
        json={"commodity_swap_id": str(SWAP), "as_of": AS_OF},
        headers=H,
    )
    assert resp.status_code == 422
    body = resp.json()
    assert body["code"] == "commodity_currency_mismatch"
    assert body["details"][0]["discount_curve_currency"] == "EUR"


def test_price_swap_not_found(client_factory: Any) -> None:
    tc = client_factory(_FakeEngineClient({}), _ro_handler(swap=False))
    resp = tc.post(
        "/v1/price/swap/commodity",
        json={"commodity_swap_id": str(SWAP), "as_of": AS_OF},
        headers=H,
    )
    assert resp.status_code == 404
    assert resp.json()["code"] == "commodity_swap_not_found"


def test_price_inline_spot_only_makes_one_engine_call(client_factory: Any) -> None:
    engine = _FakeEngineClient({EngineRpc.PRICE_COMMODITY_SWAP: _swap_response()})
    tc = client_factory(engine)
    leg1 = _leg("CommodityFixedPrice", "Pay")
    leg2 = {
        **_leg("CommodityFixedPrice", "Receive"),
        "price_type": "SpotFloatingPrice",
        "price": {"spot_id": "SYN_SPOT", "spread": 0.25},
    }
    for leg in (leg1, leg2):
        leg.pop("discount_curve_id")
        leg["discounting_curve"] = "USD_OIS"
    body = {
        "commodity_swap": {"leg1": leg1, "leg2": leg2},
        "as_of": AS_OF,
        "spot_prices": [
            {
                "name": "SYN_SPOT",
                "currency": "USD",
                "as_of_date": AS_OF,
                "pricing_calendar": "WeekendsOnly",
                "interpolation": "Linear",
                "points": [{"date": "2026-11-15", "price": 59.5}],
            }
        ],
        "curves": [DF_CURVE],
    }
    resp = tc.post("/v1/price/swap/commodity", json=body, headers=H)
    assert resp.status_code == 200, resp.text
    assert [rpc for rpc, _ in engine.calls] == [EngineRpc.PRICE_COMMODITY_SWAP]
    sent = decode("PriceCommoditySwapRequest", engine.calls[0][1])
    assert sent["pricing"]["commodity"]["spot_prices"][0]["id"] == "SYN_SPOT"
    assert sent["swaps"][0]["commodity_swap"]["leg2"]["price"] == {
        "spot_id": "SYN_SPOT",
        "spread": 0.25,
    }


def test_price_inline_unknown_reference_is_invalid(client_factory: Any) -> None:
    leg1 = _leg("CommodityFixedPrice", "Pay")
    leg2 = {
        **_leg("FuturesFloatingPrice", "Receive"),
        "price": {"contract_id": "NOPE", "nearby": 1, "roll_days_before_expiry": 0},
    }
    tc = client_factory(_FakeEngineClient({}))
    resp = tc.post(
        "/v1/price/swap/commodity",
        json={"commodity_swap": {"leg1": leg1, "leg2": leg2}, "as_of": AS_OF},
        headers=H,
    )
    assert resp.status_code == 422
    assert resp.json()["code"] == "commodity_invalid_request"
    assert resp.json()["details"][0]["field"] == "leg2.price.contract_id"


# ---------------------------------------------------------------------------
# Entity bodies
# ---------------------------------------------------------------------------


def test_stored_swap_must_reference_entities(client_factory: Any) -> None:
    tc = client_factory(_FakeEngineClient({}))
    leg = _leg("CommodityFixedPrice", "Pay")
    leg.pop("discount_curve_id")
    leg["discounting_curve"] = "USD_OIS"
    resp = tc.post(
        "/v1/commodity-swaps",
        json={"name": "x", "leg1": leg, "leg2": _leg("FuturesFloatingPrice", "Receive")},
        headers=H,
    )
    assert resp.status_code == 422


def test_periods_need_one_form(client_factory: Any) -> None:
    tc = client_factory(_FakeEngineClient({}))
    leg = _leg("CommodityFixedPrice", "Pay")
    leg["periods"] = {"start_date": "2026-12-01", "frequency": "Monthly"}
    resp = tc.post(
        "/v1/commodity-swaps",
        json={"name": "x", "leg1": leg, "leg2": _leg("FuturesFloatingPrice", "Receive")},
        headers=H,
    )
    assert resp.status_code == 422


def test_entity_bodies_are_json_serialisable() -> None:
    """The data layer json.dumps ``model_dump()`` (not mode=json): ids must be text."""

    swap = CommoditySwapCreate.model_validate(
        {
            "name": "x",
            "leg1": _leg("CommodityFixedPrice", "Pay"),
            "leg2": _leg("FuturesFloatingPrice", "Receive"),
        }
    )
    dumped = swap.model_dump()
    json.dumps(dumped)
    assert dumped["leg2"]["price"]["commodity_curve_id"] == str(CURVE)
    curve = CommodityCurveCreate.model_validate(
        {
            "name": "c",
            "currency": "USD",
            "as_of_date": AS_OF,
            "contract": CONTRACT,
            "average_quotes": [
                {
                    "price": 1.0,
                    "periods": {"periods": [{"start_date": AS_OF, "end_date": AS_OF}]},
                    "nearby": 1,
                    "roll_days_before_expiry": 0,
                    "discount_curve_id": str(DISC).upper(),
                }
            ],
        }
    )
    values = curve.model_dump()
    json.dumps({k: v for k, v in values.items() if k != "as_of_date"})
    assert values["average_quotes"][0]["discount_curve_id"] == str(DISC)


# ---------------------------------------------------------------------------
# Linked prices (quote_id)
# ---------------------------------------------------------------------------

FUT_DEC = "USD.COMMOD.SYN_CL.FUT.2026-12.PRICE"
FUT_FEB = "USD.COMMOD.SYN_CL.FUT.2027-02.PRICE"
AVG_JAN = "USD.COMMOD.SYN_CL.AVG.2027-01.PRICE"

LINKED_CONTRACT: dict[str, Any] = {
    **CONTRACT,
    "months": [
        {"month": "2026-12", "last_trade_date": "2026-11-20", "quote_id": FUT_DEC},
        {"month": "2027-01", "last_trade_date": "2026-12-21"},
        {"month": "2027-02", "last_trade_date": "2027-01-20", "price": 61.0},
    ],
}


def _avg_quote(**fields: Any) -> dict[str, Any]:
    return {
        "periods": {"start_date": "2027-01-01", "end_date": "2027-01-31", "frequency": "Once"},
        "nearby": 1,
        "roll_days_before_expiry": 0,
        **fields,
    }


def _inline_curve(contract: dict[str, Any], quotes: list[dict[str, Any]] | None = None) -> Any:
    return {
        "name": "inline",
        "currency": "USD",
        "as_of_date": AS_OF,
        "contract": contract,
        "average_quotes": quotes or [],
        "interpolation": "Linear",
    }


def test_link_and_price_on_one_month_is_a_validation_error(client_factory: Any) -> None:
    contract = copy.deepcopy(LINKED_CONTRACT)
    contract["months"][0]["price"] = 60.0
    tc = client_factory(_FakeEngineClient({}))
    resp = tc.post(
        "/v1/commodity-curves/build", json={"commodity_curve": _inline_curve(contract)}, headers=H
    )
    assert resp.status_code == 422
    body = resp.json()
    assert body["code"] == "validation_error"
    (err,) = body["details"]
    assert err["type"] == "commodity_price_xor_quote_id"
    assert err["ctx"] == {"field": "contract.months[0]", "path": "contract.months[0].quote_id"}


def test_average_quote_needs_price_or_link(client_factory: Any) -> None:
    tc = client_factory(_FakeEngineClient({}))
    for quote, path in (
        (_avg_quote(), "average_quotes[0].price"),
        (_avg_quote(price=60.8, quote_id=AVG_JAN), "average_quotes[0].quote_id"),
    ):
        resp = tc.post(
            "/v1/commodity-curves",
            json={**_inline_curve(CONTRACT, [quote]), "name": "x"},
            headers=H,
        )
        assert resp.status_code == 422, resp.text
        (err,) = resp.json()["details"]
        assert err["type"] == "commodity_price_xor_quote_id"
        assert err["ctx"]["path"] == path


def test_build_inline_linked_month_is_read_and_substituted(client_factory: Any) -> None:
    engine = _FakeEngineClient({EngineRpc.BUILD_COMMODITY_CURVES: _build_response()})
    md = _FakeMd({FUT_DEC: 60.0})
    tc = client_factory(engine, md=md)
    resp = tc.post(
        "/v1/commodity-curves/build",
        json={"commodity_curve": _inline_curve(LINKED_CONTRACT)},
        headers=H,
    )
    assert resp.status_code == 200, resp.text
    assert resp.json()["resolved_quotes"] == [
        {
            "field": "contract.months[0]",
            "path": "contract.months[0].quote_id",
            "quote_id": FUT_DEC,
            "value": 60.0,
            "date": AS_OF,
            "source": "manual",
            "month": "2026-12",
        }
    ]
    ((ids, as_of),) = md.calls
    assert ids == [FUT_DEC]
    assert as_of == date(2026, 11, 13)
    sent = decode("BuildCommodityCurvesRequest", engine.calls[0][1])
    months = sent["curves"][0]["contract"]["months"]
    assert months[0]["price"] == 60.0
    assert "quote_id" not in json.dumps(sent)
    assert months[2]["price"] == 61.0


def test_typed_curve_makes_no_market_data_call(client_factory: Any) -> None:
    engine = _FakeEngineClient({EngineRpc.BUILD_COMMODITY_CURVES: _build_response()})
    md = _FakeMd()
    tc = client_factory(engine, md=md)
    resp = tc.post("/v1/commodity-curves/build", json={"commodity_curve_id": str(CURVE)}, headers=H)
    assert resp.status_code == 200, resp.text
    assert resp.json()["resolved_quotes"] == []
    assert md.calls == []


def test_build_missing_links_name_series_date_and_row(client_factory: Any) -> None:
    contract = copy.deepcopy(LINKED_CONTRACT)
    contract["months"][2] = {**contract["months"][2], "quote_id": FUT_FEB}
    del contract["months"][2]["price"]
    curve = _curve_row(contract=contract, average_quotes=[_avg_quote(quote_id=AVG_JAN)])
    engine = _FakeEngineClient({})
    tc = client_factory(engine, _ro_handler(curve=curve), md=_FakeMd({FUT_DEC: 60.0}))
    resp = tc.post("/v1/commodity-curves/build", json={"commodity_curve_id": str(CURVE)}, headers=H)
    assert resp.status_code == 422, resp.text
    body = resp.json()
    assert body["code"] == "commodity_quote_resolution_failed"
    assert FUT_FEB in body["error"]
    assert AVG_JAN in body["error"]
    assert [(d["quote_id"], d["as_of"], d["field"], d["path"]) for d in body["details"]] == [
        (FUT_FEB, AS_OF, "contract.months[2]", "contract.months[2].quote_id"),
        (AVG_JAN, AS_OF, "average_quotes[0]", "average_quotes[0].quote_id"),
    ]
    assert body["details"][0]["month"] == "2027-02"
    assert body["details"][1]["average_quote"] == 0
    assert all(d["commodity_curve_id"] == str(CURVE) for d in body["details"])
    assert all(d["commodity_curve"] == "SYN_CL stored" for d in body["details"])
    assert engine.calls == []


def test_build_stored_mixed_curve_linked_quote_typed_months(client_factory: Any) -> None:
    curve = _curve_row(average_quotes=[_avg_quote(quote_id=AVG_JAN)])
    engine = _FakeEngineClient({EngineRpc.BUILD_COMMODITY_CURVES: _build_response()})
    tc = client_factory(engine, _ro_handler(curve=curve), md=_FakeMd({AVG_JAN: 60.81}))
    resp = tc.post("/v1/commodity-curves/build", json={"commodity_curve_id": str(CURVE)}, headers=H)
    assert resp.status_code == 200, resp.text
    (resolved,) = resp.json()["resolved_quotes"]
    assert resolved["field"] == "average_quotes[0]"
    assert resolved["average_quote"] == 0
    assert resolved["value"] == 60.81
    sent = decode("BuildCommodityCurvesRequest", engine.calls[0][1])
    assert sent["curves"][0]["average_quotes"][0]["price"] == 60.81
    assert sent["curves"][0]["contract"]["months"][0]["price"] == 60.0


def test_refused_build_on_a_linked_quote_names_the_series(client_factory: Any) -> None:
    curve = _curve_row(average_quotes=[_avg_quote(quote_id=AVG_JAN)])
    error = EngineRpcError(
        "engine RPC failed",
        code="INVALID_ARGUMENT",
        details="curves[0].average_quotes[0]: conflicts with the other quotes: ...",
        trailers={
            "quantra-error-details-bin": (
                '{"reason": "QuoteConflict", "curve": 0, "average_quote": 0, '
                '"implied_value": 60.5, "quoted_value": 60.81, "gap": 0.31, '
                '"depends_on": [{"month": "2026-12"}]}'
            )
        },
    )
    engine = _FakeEngineClient({EngineRpc.BUILD_COMMODITY_CURVES: error})
    tc = client_factory(engine, _ro_handler(curve=curve), md=_FakeMd({AVG_JAN: 60.81}))
    resp = tc.post("/v1/commodity-curves/build", json={"commodity_curve_id": str(CURVE)}, headers=H)
    assert resp.status_code == 422
    detail = resp.json()["details"][0]
    assert detail["reason"] == "QuoteConflict"
    assert detail["field"] == "average_quotes[0]"
    assert detail["quoted_value"] == 60.81
    assert detail["quote_id"] == AVG_JAN
    assert detail["resolved_value"] == 60.81
    assert detail["resolved_date"] == AS_OF


def test_price_by_id_with_a_linked_curve(client_factory: Any) -> None:
    engine = _FakeEngineClient(
        {
            EngineRpc.PRICE_COMMODITY_SWAP: _swap_response(
                quote_deltas=[{"curve_id": "SYN_CL", "month": "2026-12", "delta": 5.0}]
            ),
        }
    )
    curve = _curve_row(contract=LINKED_CONTRACT)
    tc = client_factory(engine, _ro_handler(curve=curve), md=_FakeMd({FUT_DEC: 60.0}))
    resp = tc.post(
        "/v1/price/swap/commodity",
        json={"commodity_swap_id": str(SWAP), "as_of": AS_OF},
        headers=H,
    )
    assert resp.status_code == 200, resp.text
    (used,) = resp.json()["commodity_curves"]
    assert used["resolved_quotes"][0]["quote_id"] == FUT_DEC
    assert used["resolved_quotes"][0]["value"] == 60.0
    priced = decode("PriceCommoditySwapRequest", engine.calls[0][1])
    build = priced["pricing"]["commodity"]["curve_builds"][0]
    assert build["contract"]["months"][0]["price"] == 60.0
    assert "quote_id" not in json.dumps(priced)
    # The quote delta names the linked row and its series.
    (qd,) = resp.json()["result"]["quote_deltas"]
    assert qd["field"] == "contract.months[0]"
    assert qd["quote_id"] == FUT_DEC


def test_price_with_a_missing_link_is_refused_before_the_engine(client_factory: Any) -> None:
    engine = _FakeEngineClient({})
    curve = _curve_row(contract=LINKED_CONTRACT)
    tc = client_factory(engine, _ro_handler(curve=curve), md=_FakeMd())
    resp = tc.post(
        "/v1/price/swap/commodity",
        json={"commodity_swap_id": str(SWAP), "as_of": AS_OF},
        headers=H,
    )
    assert resp.status_code == 422
    body = resp.json()
    assert body["code"] == "commodity_quote_resolution_failed"
    assert body["details"][0]["quote_id"] == FUT_DEC
    assert body["details"][0]["field"] == "contract.months[0]"
    assert engine.calls == []


def test_linked_curve_body_round_trips() -> None:
    """Export (GET body) -> import (POST body): the links survive."""

    created = CommodityCurveCreate.model_validate(
        _inline_curve(LINKED_CONTRACT, [_avg_quote(quote_id=AVG_JAN)])
    )
    dumped = json.loads(json.dumps({**created.model_dump(), "as_of_date": AS_OF}))
    again = CommodityCurveCreate.model_validate(dumped)
    assert again.contract.months[0].quote_id == FUT_DEC
    assert again.contract.months[0].price is None
    assert again.average_quotes[0].quote_id == AVG_JAN
    assert again == created


def test_resolved_quotes_carry_the_source_label(client_factory: Any) -> None:
    engine = _FakeEngineClient(
        {
            EngineRpc.BUILD_COMMODITY_CURVES: _build_response(),
            EngineRpc.PRICE_COMMODITY_SWAP: _swap_response(),
        }
    )
    md = _FakeMd({FUT_DEC: 60.0, AVG_JAN: 60.81}, labels={FUT_DEC: "synthetic"})
    curve = _curve_row(contract=LINKED_CONTRACT, average_quotes=[_avg_quote(quote_id=AVG_JAN)])
    tc = client_factory(engine, _ro_handler(curve=curve), md=md)
    built = tc.post(
        "/v1/commodity-curves/build", json={"commodity_curve_id": str(CURVE)}, headers=H
    )
    assert built.status_code == 200, built.text
    month, quote = built.json()["resolved_quotes"]
    assert month["source"] == "manual"
    assert month["source_label"] == "synthetic"
    assert "source_label" not in quote  # no label known: left out (null), never invented
    priced = tc.post(
        "/v1/price/swap/commodity",
        json={"commodity_swap_id": str(SWAP), "as_of": AS_OF},
        headers=H,
    )
    assert priced.status_code == 200, priced.text
    resolved = priced.json()["commodity_curves"][0]["resolved_quotes"]
    assert [r.get("source_label") for r in resolved] == ["synthetic", None]
