"""Engine 0.16.11 reads a ``BlackVolSpec`` grid without ``surface_interpolator``
as ``CubicStrikeLinearTime`` (``Bilinear`` before). A grid saved from 0.7.11 on
stores the interpolator explicitly so the saved object says how it prices."""

from __future__ import annotations

from typing import Any

from quantra_orchestrator.data.schemas import (
    GRID_DEFAULT_SURFACE_INTERPOLATOR,
    VolSurfaceCreate,
    VolSurfaceUpdate,
    pin_grid_interpolator,
)


def _grid(**extra: Any) -> dict[str, Any]:
    return {
        "base": {"shape": "SmileCube3D", "reference_date": "2025-06-16"},
        "expiries": ["2025-12-19"],
        "strikes": [90.0, 100.0],
        **extra,
    }


def test_new_grid_gets_the_engine_default_explicitly() -> None:
    created = VolSurfaceCreate(name="g", kind="BlackVolSpec", payload=_grid())
    assert created.payload["surface_interpolator"] == "CubicStrikeLinearTime"
    assert GRID_DEFAULT_SURFACE_INTERPOLATOR == "CubicStrikeLinearTime"


def test_explicit_interpolator_is_kept() -> None:
    created = VolSurfaceCreate(
        name="g", kind="BlackVolSpec", payload=_grid(surface_interpolator="Bilinear")
    )
    assert created.payload["surface_interpolator"] == "Bilinear"


def test_legacy_log_cubic_pair_is_left_alone() -> None:
    payload = _grid(expiry_interpolator="LogCubic", strike_interpolator="LogCubic")
    assert "surface_interpolator" not in pin_grid_interpolator("BlackVolSpec", payload)


def test_non_grid_and_other_kinds_are_untouched() -> None:
    constant = {"base": {"shape": "Constant", "constant_vol": 0.2}}
    assert pin_grid_interpolator("BlackVolSpec", constant) == constant
    term = {"base": {"shape": "AtmMatrix2D"}}
    assert pin_grid_interpolator("BlackVolSpec", term) == term
    svi = {"base": {"reference_date": "2025-06-16"}, "slices": []}
    assert pin_grid_interpolator("SviVolSpec", svi) == svi
    swaption = _grid()
    assert pin_grid_interpolator("SwaptionVolSmileCubeSpec", swaption) == swaption


def test_update_pins_only_with_the_kind() -> None:
    with_kind = VolSurfaceUpdate(kind="BlackVolSpec", payload=_grid())
    assert with_kind.payload is not None
    assert with_kind.payload["surface_interpolator"] == "CubicStrikeLinearTime"
    without_kind = VolSurfaceUpdate(payload=_grid())
    assert without_kind.payload is not None
    assert "surface_interpolator" not in without_kind.payload
