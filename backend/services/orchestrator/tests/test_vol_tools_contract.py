"""Contract tests for the typed vol-tool requests.

Covers what the portal actually sends and what the routes now guarantee:

* swap index ``fixed_leg`` / ``float_leg`` (engine-native ``fixed_*`` /
  ``float_*`` keys) reach the engine — not EUR defaults; unknown enum names 422;
* ``pricing.indices`` are registered under ``rates.indices``;
* ``pricing.quotes`` ids are resolved from MD (client values ignored);
* quote-linked vol grid cells are resolved from MD server-side, a missing
  quote is a typed 422 naming the cell, a cell with no value is a typed 422;
* surface kind from ``payload_type`` (``kind`` alias); Optionlet and
  SurfaceFromPrices are typed 422s (never misrouted);
* Hull-White ``a_lower`` / ``a_upper`` on the wire, ``a_flatness`` /
  ``a_poorly_identified`` in the response.
"""

from __future__ import annotations

import copy
from typing import Any

import flatbuffers
import pytest

from quantra_common.engine_client import EngineRpc
from quantra_common.engine_client._generated.quantra.CalibrateSwaptionModelRequest import (
    CalibrateSwaptionModelRequest,
    CalibrateSwaptionModelRequestT,
)
from quantra_common.engine_client._generated.quantra.CalibrateSwaptionModelResponse import (
    CalibrateSwaptionModelResponseT,
)
from quantra_common.engine_client._generated.quantra.enums.Calendar import Calendar
from quantra_common.engine_client._generated.quantra.enums.DayCounter import DayCounter
from quantra_common.engine_client._generated.quantra.enums.Frequency import Frequency
from quantra_common.engine_client._generated.quantra.SampleVolSurfacesRequest import (
    SampleVolSurfacesRequest,
    SampleVolSurfacesRequestT,
)
from quantra_common.engine_client._generated.quantra.SwapIndexKind import SwapIndexKind
from quantra_orchestrator.pricing._translator import (
    VolSurfaceTranslationError,
    _quote_matrix_2d,
    translate_vol_surface,
)
from quantra_orchestrator.pricing.equity_options import md_resolution as eq_md
from quantra_orchestrator.pricing.swaption import md_resolution as sw_md
from quantra_orchestrator.pricing.swaption.models import ResolvedVolSurface
from quantra_orchestrator.pricing.vol_cell_quotes import (
    scan_vol_surface_cells,
    substitute_vol_surface_cells,
)

from .test_vol_tools_api import (
    _atm_matrix_surface,
    _client,
    _FakeEngine,
    _FakeMd,
    _pricing,
    _resolved_quote,
    _sample_response,
)

_QUERY = {"vol_id": "USD-ATM"}


def _usd_swap_index() -> dict[str, Any]:
    """A USD/SOFR-style swap index exactly as the portal shapes it."""

    return {
        "id": "USD_SOFR_SWAP",
        "kind": "OisSwapIndex",
        "spot_days": 2,
        "calendar": "UnitedStatesGovernmentBond",
        "business_day_convention": "ModifiedFollowing",
        "end_of_month": False,
        "float_index_id": "SOFR",
        "fixed_leg": {
            "fixed_frequency": "Annual",
            "fixed_day_counter": "Actual360",
            "fixed_calendar": "UnitedStatesGovernmentBond",
            "fixed_bdc": "ModifiedFollowing",
            "fixed_term_bdc": "ModifiedFollowing",
            "fixed_date_rule": "Backward",
            "fixed_eom": False,
        },
        "float_leg": {
            "float_tenor": {"n": 1, "unit": "Days"},
            "float_calendar": "UnitedStatesGovernmentBond",
            "float_bdc": "ModifiedFollowing",
            "float_term_bdc": "ModifiedFollowing",
            "float_date_rule": "Backward",
            "float_eom": False,
        },
    }


def _sofr_index() -> dict[str, Any]:
    return {
        "id": "SOFR",
        "name": "SOFR",
        "index_type": "Overnight",
        "tenor": {"n": 1, "unit": "Days"},
        "fixing_days": 0,
        "calendar": "UnitedStatesGovernmentBond",
        "business_day_convention": "ModifiedFollowing",
        "day_counter": "Actual360",
        "end_of_month": False,
        "currency": "USD",
    }


def _decode_sample(engine: _FakeEngine) -> SampleVolSurfacesRequestT:
    return SampleVolSurfacesRequestT.InitFromObj(
        SampleVolSurfacesRequest.GetRootAs(bytearray(engine.calls[0][1]), 0)
    )


def _post_sample(pricing: dict[str, Any], md: _FakeMd | None = None) -> tuple[Any, _FakeEngine]:
    engine = _FakeEngine(response=_sample_response())
    with _client(engine, md or _FakeMd()) as client:
        resp = client.post(
            "/v1/vol-surfaces/sample",
            headers={"X-API-Key": "key-vol-tools"},
            json={"pricing": pricing, "queries": [dict(_QUERY)]},
        )
    return resp, engine


# ---------------------------------------------------------------------------
# Swap index conventions + indices
# ---------------------------------------------------------------------------


def test_swap_index_leg_conventions_reach_engine() -> None:
    pricing = _pricing()
    pricing["swap_indices"] = [_usd_swap_index()]
    pricing["indices"] = [_sofr_index()]
    pricing["vol_surfaces"][0]["payload"]["swap_index_id"] = "USD_SOFR_SWAP"
    resp, engine = _post_sample(pricing)
    assert resp.status_code == 200, resp.text
    decoded = _decode_sample(engine)
    swap_index = decoded.pricing.rates.swapIndices[0]
    assert swap_index.id.decode() == "USD_SOFR_SWAP"
    assert swap_index.kind == SwapIndexKind.OisSwapIndex
    assert swap_index.floatIndexId.decode() == "SOFR"
    assert swap_index.calendar == Calendar.UnitedStatesGovernmentBond
    assert swap_index.fixedLeg.fixedDayCounter == DayCounter.Actual360
    assert swap_index.fixedLeg.fixedFrequency == Frequency.Annual
    assert swap_index.fixedLeg.fixedCalendar == Calendar.UnitedStatesGovernmentBond
    assert swap_index.floatLeg.floatTenor.n == 1
    assert swap_index.floatLeg.floatTenor.unit == 0  # Days
    assert swap_index.floatLeg.floatCalendar == Calendar.UnitedStatesGovernmentBond
    # pricing.indices registered verbatim: the swap index's float index exists.
    index_ids = {i.id.decode() for i in decoded.pricing.rates.indices}
    assert "SOFR" in index_ids


def test_swap_index_defaults_follow_index_calendar() -> None:
    pricing = _pricing()
    pricing["swap_indices"] = [
        {"id": "X", "calendar": "UnitedStatesSettlement", "float_index_id": "forwarding_index"}
    ]
    resp, engine = _post_sample(pricing)
    assert resp.status_code == 200, resp.text
    swap_index = _decode_sample(engine).pricing.rates.swapIndices[0]
    assert swap_index.fixedLeg.fixedCalendar == Calendar.UnitedStatesSettlement
    assert swap_index.floatLeg.floatCalendar == Calendar.UnitedStatesSettlement
    assert swap_index.fixedLeg.fixedDayCounter == DayCounter.Thirty360
    assert swap_index.floatLeg.floatTenor.n == 6


@pytest.mark.parametrize(
    ("path", "value"),
    [
        (("fixed_leg", "fixed_day_counter"), "Act360"),
        (("fixed_leg", "fixed_frequency"), "Yearly"),
        (("float_leg", "float_calendar"), "NewYork"),
    ],
)
def test_swap_index_unknown_enum_is_422(path: tuple[str, str], value: str) -> None:
    pricing = _pricing()
    swap_index = _usd_swap_index()
    swap_index[path[0]][path[1]] = value
    pricing["swap_indices"] = [swap_index]
    resp, engine = _post_sample(pricing)
    assert resp.status_code == 422, resp.text
    assert resp.json()["code"] == "validation_error"
    assert engine.calls == []


def test_unknown_pricing_key_is_422() -> None:
    pricing = _pricing()
    pricing["volatility"] = {}
    resp, engine = _post_sample(pricing)
    assert resp.status_code == 422, resp.text
    assert engine.calls == []


# ---------------------------------------------------------------------------
# pricing.quotes
# ---------------------------------------------------------------------------


def test_pricing_quotes_resolved_from_md_client_value_ignored() -> None:
    pricing = _pricing()
    pricing["quotes"] = [{"id": "USD.IRS.1Y", "kind": "Rate", "value": 99.0}]
    md = _FakeMd(results=[_resolved_quote(canonical_id="USD.IRS.1Y", value=0.031)])
    resp, _engine = _post_sample(pricing, md)
    assert resp.status_code == 200, resp.text
    assert md.calls
    assert md.calls[0][0] == ["USD.IRS.1Y"]


def test_pricing_quotes_missing_in_md_is_typed_422() -> None:
    pricing = _pricing()
    pricing["quotes"] = [{"id": "USD.NOPE.1Y", "value": 0.03}]
    resp, engine = _post_sample(pricing, _FakeMd(results=[]))
    assert resp.status_code == 422, resp.text
    body = resp.json()
    assert body["code"] == "vol_tool_quote_resolution_failed"
    assert body["details"][0]["used_in"] == "pricing.quotes"
    assert engine.calls == []


# ---------------------------------------------------------------------------
# Quote-linked vol cells
# ---------------------------------------------------------------------------


def _linked_matrix_surface() -> dict[str, Any]:
    surface = _atm_matrix_surface()
    vols = surface["payload"]["payload"]["vols"]
    vols["values"] = [0.006, None, 0.007, 0.0]
    vols["quote_ids"] = ["", "EUR.SWVOL.1Yx10Y", None, "EUR.SWVOL.2Yx10Y"]
    return surface


def test_quote_linked_cells_resolved_server_side() -> None:
    pricing = _pricing()
    pricing["vol_surfaces"] = [_linked_matrix_surface()]
    md = _FakeMd(
        results=[
            _resolved_quote(canonical_id="EUR.SWVOL.1Yx10Y", value=0.0066),
            _resolved_quote(canonical_id="EUR.SWVOL.2Yx10Y", value=0.0077),
        ]
    )
    resp, engine = _post_sample(pricing, md)
    assert resp.status_code == 200, resp.text
    assert set(md.calls[0][0]) == {"EUR.SWVOL.1Yx10Y", "EUR.SWVOL.2Yx10Y"}
    vols = _decode_sample(engine).pricing.volatility.volSurfaces[0].payload.payload.vols
    assert [float(v) for v in vols.values] == [0.006, 0.0066, 0.007, 0.0077]
    assert not vols.quoteIds


def test_missing_cell_quote_is_422_naming_the_cell() -> None:
    pricing = _pricing()
    pricing["vol_surfaces"] = [_linked_matrix_surface()]
    md = _FakeMd(results=[_resolved_quote(canonical_id="EUR.SWVOL.1Yx10Y", value=0.0066)])
    resp, engine = _post_sample(pricing, md)
    assert resp.status_code == 422, resp.text
    body = resp.json()
    assert body["code"] == "vol_tool_quote_resolution_failed"
    detail = body["details"][0]
    assert detail == {
        "quote_id": "EUR.SWVOL.2Yx10Y",
        "vol_surface": "USD-ATM",
        "field": "vols",
        "cell": [1, 1],
        "used_in": "vol_surface_cell",
        "as_of": "2026-05-13",
    }
    assert "USD-ATM.vols[1, 1]" in body["error"]
    assert engine.calls == []


def test_cell_without_value_or_quote_is_422() -> None:
    pricing = _pricing()
    surface = _atm_matrix_surface()
    surface["payload"]["payload"]["vols"]["values"] = [0.006, None, 0.007, 0.0075]
    pricing["vol_surfaces"] = [surface]
    resp, engine = _post_sample(pricing)
    assert resp.status_code == 422, resp.text
    body = resp.json()
    assert body["code"] == "vol_tool_surface_invalid_cell"
    assert body["details"][0]["cell"] == [0, 1]
    assert engine.calls == []


def test_cell_scan_tensor_coordinates_and_substitution() -> None:
    payload = {
        "payload": {
            "vols": {
                "n_1": 2,
                "n_2": 2,
                "n_3": 3,
                "values": [0.2] * 12,
                "quote_ids": [""] * 11 + ["Q.LAST"],
            }
        }
    }
    refs, problems = scan_vol_surface_cells("S", payload)
    assert problems == []
    assert [(r.quote_id, r.cell) for r in refs] == [("Q.LAST", (1, 1, 2))]
    out = substitute_vol_surface_cells(payload, {"Q.LAST": 0.33})
    assert out["payload"]["vols"]["values"][-1] == 0.33
    assert "quote_ids" not in out["payload"]["vols"]
    assert "quote_ids" in payload["payload"]["vols"]  # input untouched


def test_translator_refuses_unresolved_quote_cells() -> None:
    surface = ResolvedVolSurface(name="S", kind="SwaptionVolSpec", payload={})
    with pytest.raises(VolSurfaceTranslationError):
        _quote_matrix_2d(
            {"n_rows": 1, "n_cols": 2, "values": [0.0, 0.1], "quote_ids": ["Q", ""]},
            vol_surface=surface,
        )


# ---------------------------------------------------------------------------
# Surface kinds
# ---------------------------------------------------------------------------


def test_payload_type_is_the_kind_and_kind_alias_agrees() -> None:
    pricing = _pricing()
    surface = pricing["vol_surfaces"][0]
    surface.pop("kind")
    surface["payload_type"] = "SwaptionVolSpec"
    resp, _ = _post_sample(pricing)
    assert resp.status_code == 200, resp.text

    conflicting = copy.deepcopy(pricing)
    conflicting["vol_surfaces"][0]["kind"] = "BlackVolSpec"
    resp, engine = _post_sample(conflicting)
    assert resp.status_code == 422, resp.text
    assert resp.json()["code"] == "vol_tool_invalid_request"
    assert engine.calls == []


def test_optionlet_surface_is_typed_unsupported() -> None:
    pricing = _pricing()
    pricing["vol_surfaces"] = [
        {
            "id": "CAPVOL",
            "payload_type": "OptionletVolSpec",
            "payload": {"base": {"shape": "Constant", "constant_vol": 0.2}},
        }
    ]
    resp, engine = _post_sample(pricing)
    assert resp.status_code == 422, resp.text
    assert resp.json()["code"] == "vol_tool_surface_unsupported"
    assert engine.calls == []


def test_surface_from_prices_is_typed_unsupported() -> None:
    pricing = _pricing()
    pricing["vol_surfaces"] = [
        {
            "id": "EQ",
            "payload_type": "BlackVolSpec",
            "payload": {
                "base": {"reference_date": "2026-05-13", "shape": "SurfaceFromPrices"},
                "surface_prices": {"n_rows": 1, "n_cols": 1, "values": [5.0]},
            },
        }
    ]
    resp, engine = _post_sample(pricing)
    assert resp.status_code == 422, resp.text
    body = resp.json()
    assert body["code"] == "vol_tool_surface_unsupported"
    assert body["details"][0]["shape"] == "SurfaceFromPrices"
    assert engine.calls == []


def test_query_surface_type_must_match_surface_kind() -> None:
    engine = _FakeEngine(response=_sample_response())
    with _client(engine, _FakeMd()) as client:
        resp = client.post(
            "/v1/vol-surfaces/sample",
            headers={"X-API-Key": "key-vol-tools"},
            json={
                "pricing": _pricing(),
                "queries": [{"vol_id": "USD-ATM", "surface_type": "EquityBlack"}],
            },
        )
    assert resp.status_code == 422, resp.text
    assert resp.json()["code"] == "vol_tool_invalid_request"
    assert engine.calls == []


# ---------------------------------------------------------------------------
# Hull-White bounds + identification
# ---------------------------------------------------------------------------


def _hw_response(*, flatness: float | None, poorly: bool | None) -> bytes:
    resp = CalibrateSwaptionModelResponseT()
    resp.modelId = "HW-1"
    resp.hwA = 0.002
    resp.hwSigma = 0.009
    resp.rmse = 0.0002
    resp.numHelpers = 4
    resp.gridRows = 2
    resp.gridCols = 2
    resp.gridPoints = 4
    resp.aFlatness = flatness
    resp.aPoorlyIdentified = poorly
    builder = flatbuffers.Builder(256)
    builder.Finish(resp.Pack(builder))
    return bytes(builder.Output())


def _hw_body(**calibration: Any) -> dict[str, Any]:
    pricing = _pricing()
    pricing["models"] = [
        {
            "id": "HW-1",
            "payload_type": "SwaptionModelSpec",
            "payload": {"model_type": "HullWhiteLattice"},
        }
    ]
    return {
        "pricing": pricing,
        "model_id": "HW-1",
        "calibration": {
            "swaption_vol_id": "USD-ATM",
            "discount_curve_id": "USD-OIS",
            "forwarding_curve_id": "USD-OIS",
            "expiries": [{"n": 1, "unit": "Years"}],
            "tenors": [{"n": 5, "unit": "Years"}],
            **calibration,
        },
    }


def test_hw_bounds_on_wire_and_identification_in_response() -> None:
    engine = _FakeEngine(response=_hw_response(flatness=0.004, poorly=True))
    with _client(engine, _FakeMd()) as client:
        resp = client.post(
            "/v1/calibrate-swaption-model",
            headers={"X-API-Key": "key-vol-tools"},
            json=_hw_body(a_lower=0.0005, a_upper=0.2),
        )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["a_flatness"] == pytest.approx(0.004)
    assert body["a_poorly_identified"] is True
    rpc, raw = engine.calls[0]
    assert rpc == EngineRpc.CALIBRATE_SWAPTION_MODEL
    decoded = CalibrateSwaptionModelRequestT.InitFromObj(
        CalibrateSwaptionModelRequest.GetRootAs(bytearray(raw), 0)
    )
    assert decoded.calibration.aLower == pytest.approx(0.0005)
    assert decoded.calibration.aUpper == pytest.approx(0.2)
    # model kind taken from payload.model_type, not the envelope tag
    model = decoded.pricing.volatility.models[0]
    assert model.id.decode() == "HW-1"


def test_hw_defaults_and_absent_identification_omitted() -> None:
    engine = _FakeEngine(response=_hw_response(flatness=None, poorly=None))
    with _client(engine, _FakeMd()) as client:
        resp = client.post(
            "/v1/calibrate-swaption-model",
            headers={"X-API-Key": "key-vol-tools"},
            json=_hw_body(calibrate_a=False),
        )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert "a_flatness" not in body
    assert "a_poorly_identified" not in body
    decoded = CalibrateSwaptionModelRequestT.InitFromObj(
        CalibrateSwaptionModelRequest.GetRootAs(bytearray(engine.calls[0][1]), 0)
    )
    assert decoded.calibration.aLower == pytest.approx(0.001)
    assert decoded.calibration.aUpper == pytest.approx(1.0)


def test_hw_nonpositive_bound_is_422() -> None:
    engine = _FakeEngine(response=_hw_response(flatness=None, poorly=None))
    with _client(engine, _FakeMd()) as client:
        resp = client.post(
            "/v1/calibrate-swaption-model",
            headers={"X-API-Key": "key-vol-tools"},
            json=_hw_body(a_lower=0.0),
        )
    assert resp.status_code == 422, resp.text
    assert engine.calls == []


# ---------------------------------------------------------------------------
# Shared translator: linked cells on every pricing path
# ---------------------------------------------------------------------------


def _sabr_params_payload(alpha: dict[str, Any]) -> dict[str, Any]:
    def m(vals: list[Any]) -> dict[str, Any]:
        return {"n_rows": 1, "n_cols": 2, "values": vals}

    return {
        "swap_index_id": "EUR_SWAP_6M",
        "payload_type": "SwaptionSabrParamsSpec",
        "payload": {
            "base": {"reference_date": "2026-05-13", "volatility_type": "Lognormal"},
            "expiries": [{"n": 1, "unit": "Years"}],
            "tenors": [{"n": 5, "unit": "Years"}, {"n": 10, "unit": "Years"}],
            "alpha": alpha,
            "beta": m([0.5, 0.5]),
            "rho": m([-0.2, -0.1]),
            "nu": m([0.4, 0.3]),
        },
    }


def _packed(surface: ResolvedVolSurface, quote_map: dict[str, float]) -> tuple[bytes, list[str]]:
    missing: list[str] = []
    spec = translate_vol_surface(
        surface, quote_map, default_reference_date="2026-05-13", missing_quotes=missing
    )
    builder = flatbuffers.Builder(1024)
    builder.ForceDefaults(True)
    builder.Finish(spec.Pack(builder))
    return bytes(builder.Output()), missing


def test_translator_resolves_linked_cells_like_inline_values() -> None:
    linked = ResolvedVolSurface(
        name="S",
        kind="SwaptionVolSpec",
        payload=_sabr_params_payload(
            {"n_rows": 1, "n_cols": 2, "values": [None, 0.031], "quote_ids": ["Q.A", ""]}
        ),
    )
    inline = ResolvedVolSurface(
        name="S",
        kind="SwaptionVolSpec",
        payload=_sabr_params_payload({"n_rows": 1, "n_cols": 2, "values": [0.033, 0.031]}),
    )
    linked_bytes, linked_missing = _packed(linked, {"Q.A": 0.033})
    inline_bytes, _ = _packed(inline, {})
    assert linked_missing == []
    assert linked_bytes == inline_bytes


def test_translator_batches_missing_cell_quotes() -> None:
    linked = ResolvedVolSurface(
        name="S",
        kind="SwaptionVolSpec",
        payload=_sabr_params_payload(
            {"n_rows": 1, "n_cols": 2, "values": [None, None], "quote_ids": ["Q.A", "Q.B"]}
        ),
    )
    _, missing = _packed(linked, {"Q.A": 0.033})
    assert missing == ["Q.B"]


def test_translator_rejects_cell_without_value_or_quote() -> None:
    surface = ResolvedVolSurface(
        name="S",
        kind="SwaptionVolSpec",
        payload=_sabr_params_payload({"n_rows": 1, "n_cols": 2, "values": [0.03, None]}),
    )
    with pytest.raises(VolSurfaceTranslationError):
        _packed(surface, {})


def test_product_walkers_collect_cell_quote_ids() -> None:
    payload = _sabr_params_payload(
        {"n_rows": 1, "n_cols": 2, "values": [None, 0.031], "quote_ids": ["Q.A", ""]}
    )
    surface = ResolvedVolSurface(name="S", kind="SwaptionVolSpec", payload=payload)
    assert sw_md.collect_quote_ids([], surface) == ["Q.A"]
    assert "Q.A" in eq_md._walk_vol_surface_payload(payload)
