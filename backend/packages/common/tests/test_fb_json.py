"""Tests for the schema-driven engine JSON <-> FlatBuffers converter."""

from __future__ import annotations

from typing import Any

import flatbuffers
import pytest

from quantra_common.engine_client import fb_json
from quantra_common.engine_client._generated.quantra.BlackVolBaseSpec import BlackVolBaseSpec
from quantra_common.engine_client._generated.quantra.Period import Period
from quantra_common.engine_client._generated.quantra.SviVolSpec import SviVolSpec
from quantra_common.engine_client._generated.quantra.VolatilityMarketData import (
    VolatilityMarketDataT,
)
from quantra_common.engine_client._generated.quantra.VolSurfaceOutputGrid import (
    VolSurfaceOutputGrid,
)
from quantra_common.engine_client._generated.quantra.VolSurfaceSpec import VolSurfaceSpec

# Synthetic (stated round numbers, never traded).
_SVI_SURFACE: dict[str, Any] = {
    "id": "SYN_VOL",
    "payload_type": "SviVolSpec",
    "payload": {
        "base": {
            "reference_date": "2026-09-30",
            "calendar": "NullCalendar",
            "business_day_convention": "Unadjusted",
            "day_counter": "Actual365Fixed",
        },
        "slices": [
            {
                "expiry": "2026-10-16",
                "forward": 24000.0,
                "a": 0.001,
                "b": 0.02,
                "sigma": 0.03,
                "rho": -0.5,
                "m": 0.01,
                "strike_min": 19000.0,
                "strike_max": 29000.0,
            }
        ],
        "time_interpolation": "LinearTotalVariance",
        "allow_extrapolation": True,
        "local_vol_time_extrapolation": "FlatLocalVol",
        "local_vol_strike_range": "PerExpiry",
    },
}


def _vtable_present(tab: Any, slot: int) -> bool:
    return bool(tab.Offset(4 + 2 * slot))


def test_round_trip_keeps_every_field() -> None:
    buf = fb_json.pack(fb_json.from_json("VolSurfaceSpec", _SVI_SURFACE))
    assert fb_json.decode("VolSurfaceSpec", buf) == _SVI_SURFACE


def test_absent_fields_stay_off_the_wire() -> None:
    # base.shape / constant_vol / quote_id must be ABSENT on an SVI base (the
    # engine rejects them); the object API would otherwise write the default.
    buf = fb_json.pack(fb_json.from_json("VolSurfaceSpec", _SVI_SURFACE))
    spec = VolSurfaceSpec.GetRootAs(bytearray(buf), 0)
    table = spec.Payload()
    svi = SviVolSpec()
    svi.Init(table.Bytes, table.Pos)
    base = svi.Base()
    assert isinstance(base, BlackVolBaseSpec)
    slots = fb_json._slots("quantra_BlackVolBaseSpec")
    assert not _vtable_present(base._tab, slots["shape"])
    assert not _vtable_present(base._tab, slots["constant_vol"])
    assert _vtable_present(base._tab, slots["calendar"])
    decoded = fb_json.decode("VolSurfaceSpec", buf)
    assert "shape" not in decoded["payload"]["base"]


def test_present_default_is_written() -> None:
    # unit Days is enum value 0 (the schema default): present => on the wire.
    request = {"strikes_as_moneyness": [0.9, 1.1], "expiries": [{"n": 16, "unit": "Days"}]}
    buf = fb_json.pack(fb_json.from_json("VolSurfaceOutputGrid", request))
    decoded = fb_json.decode("VolSurfaceOutputGrid", buf)
    assert decoded == request
    period_slots = fb_json._slots("quantra_Period")
    grid = VolSurfaceOutputGrid.GetRootAs(bytearray(buf), 0)
    period = grid.Expiries(0)
    assert isinstance(period, Period)
    assert _vtable_present(period._tab, period_slots["unit"])


@pytest.mark.parametrize(
    ("value", "path"),
    [
        (
            {"id": "X", "payload_type": "SviVolSpec", "payload": {"slices": [], "bogus": 1}},
            "payload.bogus",
        ),
        ({"id": "X", "payload_type": "NotAPayload", "payload": {}}, "payload_type"),
        ({"id": "X", "payload": {"slices": []}}, "payload"),
        ({"payload_type": "SviVolSpec", "payload": {"slices": []}}, "id"),
        ({"id": 3}, "id"),
    ],
)
def test_bad_values_raise_with_path(value: dict[str, Any], path: str) -> None:
    with pytest.raises(fb_json.FbJsonError) as excinfo:
        fb_json.from_json("VolSurfaceSpec", value)
    assert excinfo.value.path == path


def test_enum_given_as_int_is_accepted_and_rendered_by_name() -> None:
    grid = {"expiries": [{"n": 1, "unit": 8}]}
    buf = fb_json.pack(fb_json.from_json("VolSurfaceOutputGrid", grid))
    assert fb_json.decode("VolSurfaceOutputGrid", buf) == {"expiries": [{"n": 1, "unit": "Years"}]}


@pytest.mark.parametrize(
    ("table", "value"),
    [
        (
            "SviVolSpec",
            {
                "slices": [],
                "time_interpolation": "LinearTotalVarianceForwardMoneyness",
                "spot": 5.0,
            },
        ),
        (
            "BlackVolSpec",
            {
                "surface_interpolator": "CubicStrikeLinearTimeForwardMoneyness",
                "expiry_forwards": [100.0, 101.5],
            },
        ),
    ],
)
def test_engine_0_16_10_forward_moneyness_values_round_trip(
    table: str, value: dict[str, Any]
) -> None:
    buf = fb_json.pack(fb_json.from_json(table, value))
    assert fb_json.decode(table, buf) == value


def test_unknown_table_name() -> None:
    with pytest.raises(fb_json.FbJsonError):
        fb_json.from_json("NoSuchTable", {})


def test_presence_holds_with_any_forcedefaults_builder_and_mixed_objects() -> None:
    # A converted payload nested in a hand-built object, packed by a plain
    # ForceDefaults(True) builder (what the product engine_io modules use).
    market = VolatilityMarketDataT()
    market.volSurfaces = [fb_json.from_json("VolSurfaceSpec", _SVI_SURFACE)]
    builder = flatbuffers.Builder(1024)
    builder.ForceDefaults(True)
    builder.Finish(market.Pack(builder))
    decoded = fb_json.decode("VolatilityMarketData", bytes(builder.Output()))
    assert decoded["vol_surfaces"] == [_SVI_SURFACE]
    assert fb_json._PACKING == {}
