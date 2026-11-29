"""Translator: equity vol payloads in the engine's shape (SVI, eSSVI, grids).

Payloads are the engine's own ``/calibrate-vol-surface`` output on its
synthetic NDX-like sheet (``fixtures/equity_vol``); the eSSVI one is a
hand-written synthetic payload with stated round numbers.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from quantra_common.engine_client import fb_json
from quantra_common.engine_client._generated.quantra.VolPayload import VolPayload
from quantra_orchestrator.pricing._translator import (
    VolSurfaceTranslationError,
    translate_vol_surface,
)
from quantra_orchestrator.pricing.swaption.models import ResolvedVolSurface

SURFACE: dict[str, Any] = json.loads(
    (
        Path(__file__).parent / "fixtures/equity_vol/synthetic_ndx_like_svi_surface_response.json"
    ).read_text()
)

SSVI_PAYLOAD: dict[str, Any] = {
    "base": {
        "reference_date": "2026-09-30",
        "calendar": "NullCalendar",
        "business_day_convention": "Unadjusted",
        "day_counter": "Actual365Fixed",
    },
    "spot": 100.0,
    "slices": [
        {"expiry": "2026-12-30", "forward": 101.0, "theta": 0.01, "rho": -0.5, "psi": 0.1},
        {"expiry": "2027-09-30", "forward": 104.0, "theta": 0.04, "rho": -0.5, "psi": 0.2},
    ],
}


def _spec(kind: str, payload: dict[str, Any], name: str = "S") -> Any:
    surface = ResolvedVolSurface(id=None, name=name, kind=kind, payload=payload)
    missing: list[str] = []
    spec = translate_vol_surface(
        surface, {}, default_reference_date="2026-09-30", missing_quotes=missing
    )
    assert missing == []
    return spec


def _wire(spec: Any) -> dict[str, Any]:
    return fb_json.decode("VolSurfaceSpec", fb_json.pack(spec))


@pytest.mark.parametrize(
    ("kind", "payload", "union"),
    [
        ("SviVolSpec", SURFACE["vol_surface_spec_svi"]["payload"], VolPayload.SviVolSpec),
        ("BlackVolSpec", SURFACE["vol_surface_spec"]["payload"], VolPayload.BlackVolSpec),
        ("SsviVolSpec", SSVI_PAYLOAD, VolPayload.SsviVolSpec),
    ],
)
def test_engine_payload_goes_out_as_stored(kind: str, payload: dict[str, Any], union: int) -> None:
    stored = {**payload, "provenance": {"method": "x", "licensed": True}}
    spec = _spec(kind, stored, name="NDX_SURF")
    assert spec.payloadType == union
    wire = _wire(spec)
    assert wire == {"id": "NDX_SURF", "payload_type": kind, "payload": payload}


def test_svi_base_keeps_shape_absent() -> None:
    wire = _wire(_spec("SviVolSpec", SURFACE["vol_surface_spec_svi"]["payload"]))
    assert "shape" not in wire["payload"]["base"]
    assert "constant_vol" not in wire["payload"]["base"]


def test_grid_with_quote_linked_cells_is_resolved() -> None:
    grid = json.loads(json.dumps(SURFACE["vol_surface_spec"]["payload"]))
    values = grid["surface_vols"]["values"]
    grid["surface_vols"]["quote_ids"] = ["SYN.VOL.CELL0"] + [""] * (len(values) - 1)
    surface = ResolvedVolSurface(id=None, name="G", kind="BlackVolSpec", payload=grid)
    missing: list[str] = []
    spec = translate_vol_surface(
        surface,
        {"SYN.VOL.CELL0": 0.42},
        default_reference_date="2026-09-30",
        missing_quotes=missing,
    )
    sent = _wire(spec)["payload"]["surface_vols"]
    assert sent["values"][0] == 0.42
    assert sent["values"][1:] == values[1:]
    assert "quote_ids" not in sent


@pytest.mark.parametrize(
    ("kind", "payload", "match"),
    [
        ("SviVolSpec", {"slices": [], "unknown_field": 1}, "unknown_field"),
        ("SsviVolSpec", {**SSVI_PAYLOAD, "spot": "100"}, "spot"),
        (
            "BlackVolSpec",
            {
                **SURFACE["vol_surface_spec"]["payload"],
                "base": {**SURFACE["vol_surface_spec"]["payload"]["base"], "quote_id": "SYN.Q"},
            },
            "quote_id",
        ),
        (
            "BlackVolSpec",
            {"base": {"reference_date": "2026-09-30", "shape": "SurfaceFromPrices"}},
            "SurfaceFromPrices",
        ),
    ],
)
def test_bad_equity_payloads_are_typed(kind: str, payload: dict[str, Any], match: str) -> None:
    with pytest.raises(VolSurfaceTranslationError, match=match):
        _spec(kind, payload)


def test_constant_black_vol_unchanged() -> None:
    wire = _wire(_spec("BlackVolSpec", {"base": {"constant_vol": 0.2}}))
    assert wire["payload"]["base"]["shape"] == "Constant"
    assert wire["payload"]["base"]["constant_vol"] == 0.2


# --- engine 0.16.10: time interpolation at fixed forward moneyness ---------
# Two enum values (``SurfaceInterpolator2D.CubicStrikeLinearTimeForwardMoneyness``,
# ``SviTimeInterpolation.LinearTotalVarianceForwardMoneyness``) and two optional
# fields (``BlackVolSpec.expiry_forwards``, ``SviVolSpec.spot``) that
# ``/calibrate-vol-surface`` now returns. A saved surface carrying them must go
# out exactly as stored; a payload without them must not gain them.


def _fwd_moneyness_grid() -> dict[str, Any]:
    grid: dict[str, Any] = json.loads(json.dumps(SURFACE["vol_surface_spec"]["payload"]))
    grid["surface_interpolator"] = "CubicStrikeLinearTimeForwardMoneyness"
    grid["expiry_forwards"] = [100.0 + i for i in range(len(grid["expiries"]))]
    grid["spot"] = 99.5
    return grid


def _fwd_moneyness_svi() -> dict[str, Any]:
    svi: dict[str, Any] = json.loads(json.dumps(SURFACE["vol_surface_spec_svi"]["payload"]))
    svi["time_interpolation"] = "LinearTotalVarianceForwardMoneyness"
    svi["spot"] = 99.5
    return svi


def test_forward_moneyness_grid_goes_out_as_stored() -> None:
    grid = _fwd_moneyness_grid()
    wire = _wire(_spec("BlackVolSpec", {**grid, "provenance": {"method": "x"}}))
    assert wire["payload"] == grid
    assert wire["payload"]["surface_interpolator"] == "CubicStrikeLinearTimeForwardMoneyness"
    assert wire["payload"]["expiry_forwards"] == grid["expiry_forwards"]


def test_forward_moneyness_svi_goes_out_as_stored() -> None:
    svi = _fwd_moneyness_svi()
    wire = _wire(_spec("SviVolSpec", svi))
    assert wire["payload"] == svi
    assert wire["payload"]["time_interpolation"] == "LinearTotalVarianceForwardMoneyness"
    assert wire["payload"]["spot"] == 99.5


def test_fixed_strike_payloads_do_not_gain_the_new_fields() -> None:
    grid = _wire(_spec("BlackVolSpec", SURFACE["vol_surface_spec"]["payload"]))["payload"]
    svi = _wire(_spec("SviVolSpec", SURFACE["vol_surface_spec_svi"]["payload"]))["payload"]
    assert grid["surface_interpolator"] == "CubicStrikeLinearTime"
    assert "expiry_forwards" not in grid
    assert svi["time_interpolation"] == "LinearTotalVariance"
    assert "spot" not in svi


@pytest.mark.parametrize(
    ("kind", "mutate", "match"),
    [
        ("SviVolSpec", {"time_interpolation": "ForwardMoneyness"}, "time_interpolation"),
        ("SviVolSpec", {"spot": "99.5"}, "spot"),
        ("BlackVolSpec", {"surface_interpolator": "CubicForward"}, "surface_interpolator"),
        ("BlackVolSpec", {"expiry_forwards": ["a"]}, "expiry_forwards"),
    ],
)
def test_bad_forward_moneyness_values_are_typed(
    kind: str, mutate: dict[str, Any], match: str
) -> None:
    base = _fwd_moneyness_svi() if kind == "SviVolSpec" else _fwd_moneyness_grid()
    with pytest.raises(VolSurfaceTranslationError, match=match) as excinfo:
        _spec(kind, {**base, **mutate})
    assert excinfo.value.details is not None
    assert match in excinfo.value.details[0]["field"]
