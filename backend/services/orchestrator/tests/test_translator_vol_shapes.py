"""Swaption smile-cube / SABR-params translation + no silent constant-vol fallback.

Engine 0.16.6 contract (``flatbuffers/fbs/volatility.fbs``): a
``SwaptionVolSpec`` carries one of five payloads. The translator used to map
only Constant / AtmMatrix / SabrCalibrate and sent every other body down the
constant path, so a smile cube or a SABR-params surface priced silently on
``base.constant_vol``. These tests pin the two new branches, the flat body the
portal's swaption page sends (no ``payload_type``; ``base.shape`` decides), and
the typed 422s for anything the translator cannot map (swaption and equity).
"""

from __future__ import annotations

from typing import Any

import flatbuffers
import pytest

from quantra_common.engine_client._generated.quantra.enums.Interpolator import Interpolator
from quantra_common.engine_client._generated.quantra.enums.SwaptionStrikeKind import (
    SwaptionStrikeKind,
)
from quantra_common.engine_client._generated.quantra.enums.TimeUnit import TimeUnit
from quantra_common.engine_client._generated.quantra.enums.VolatilityType import (
    VolatilityType,
)
from quantra_common.engine_client._generated.quantra.enums.VolSurfaceShape import (
    VolSurfaceShape,
)
from quantra_common.engine_client._generated.quantra.ModelSpec import ModelSpecT
from quantra_common.engine_client._generated.quantra.SwapIndexKind import SwapIndexKind
from quantra_common.engine_client._generated.quantra.SwaptionVolPayload import (
    SwaptionVolPayload,
)
from quantra_common.engine_client._generated.quantra.VolSurfaceSpec import (
    VolSurfaceSpec,
    VolSurfaceSpecT,
)
from quantra_orchestrator.pricing._translator import (
    ModelTranslationError,
    VolSurfaceTranslationError,
    swap_indices_for_vol_surfaces,
    translate_model,
    translate_vol_surface,
)
from quantra_orchestrator.pricing.swaption.models import (
    ResolvedSwaptionModel,
    ResolvedVolSurface,
)

_BASE: dict[str, Any] = {
    "reference_date": "2025-01-15",
    "calendar": "TARGET",
    "business_day_convention": "ModifiedFollowing",
    "day_counter": "Actual365Fixed",
    "volatility_type": "Lognormal",
}
_EXPIRIES = [{"n": 1, "unit": "Years"}, {"n": 2, "unit": "Years"}]
_TENORS = [{"n": 5, "unit": "Years"}, {"n": 10, "unit": "Years"}]
_CUBE_VALUES = [0.2, 0.22, 0.24, 0.21, 0.23, 0.25, 0.22, 0.24, 0.26, 0.23, 0.25, 0.27]


def _grid(values: list[float]) -> dict[str, Any]:
    return {"n_rows": 2, "n_cols": 2, "values": values}


def _smile_cube_inner(**extra: Any) -> dict[str, Any]:
    inner: dict[str, Any] = {
        "base": {**_BASE, "shape": "SmileCube3D"},
        "expiries": _EXPIRIES,
        "tenors": _TENORS,
        "strikes": [-0.01, 0.0, 0.01],
        "strike_kind": "SpreadFromATM",
        "vols": {"n_1": 2, "n_2": 2, "n_3": 3, "values": _CUBE_VALUES},
    }
    inner.update(extra)
    return inner


def _sabr_params_inner() -> dict[str, Any]:
    return {
        "base": {**_BASE, "shape": "SabrParams", "constant_vol": 0.01},
        "expiries": _EXPIRIES,
        "tenors": _TENORS,
        "alpha": _grid([0.03, 0.031, 0.032, 0.033]),
        "beta": _grid([0.5, 0.5, 0.5, 0.5]),
        "rho": _grid([-0.2, -0.25, -0.3, -0.35]),
        "nu": _grid([0.4, 0.45, 0.5, 0.55]),
    }


def _nested(payload_type: str, inner: dict[str, Any]) -> dict[str, Any]:
    return {"swap_index_id": "EUR_SWAP_6M", "payload_type": payload_type, "payload": inner}


def _flat(inner: dict[str, Any]) -> dict[str, Any]:
    """The portal swaption page's body: inner spec lifted to ``payload``, no discriminator."""

    return {**inner, "swap_index_id": "EUR_SWAP_6M"}


def _translate(payload: dict[str, Any], *, kind: str = "SwaptionVolSpec") -> VolSurfaceSpecT:
    surface = ResolvedVolSurface(id=None, name="vol", kind=kind, payload=payload)
    return translate_vol_surface(
        surface, {}, default_reference_date="2025-01-15", missing_quotes=[]
    )


def _roundtrip(spec: VolSurfaceSpecT) -> VolSurfaceSpecT:
    builder = flatbuffers.Builder(2048)
    builder.ForceDefaults(True)
    builder.Finish(spec.Pack(builder))
    return VolSurfaceSpecT.InitFromObj(VolSurfaceSpec.GetRootAs(bytearray(builder.Output()), 0))


@pytest.mark.parametrize(
    "payload",
    [_nested("SwaptionVolSmileCubeSpec", _smile_cube_inner()), _flat(_smile_cube_inner())],
    ids=["nested", "flat"],
)
def test_smile_cube_translates_and_survives_the_wire(payload: dict[str, Any]) -> None:
    spec = _roundtrip(_translate(payload))
    swaption_vol = spec.payload
    assert swaption_vol.swapIndexId == b"EUR_SWAP_6M"  # decoded strings are bytes
    assert swaption_vol.payloadType == SwaptionVolPayload.SwaptionVolSmileCubeSpec
    cube = swaption_vol.payload
    assert cube.base.shape == VolSurfaceShape.SmileCube3D
    assert cube.base.volatilityType == VolatilityType.Lognormal
    assert [(p.n, p.unit) for p in cube.expiries] == [(1, TimeUnit.Years), (2, TimeUnit.Years)]
    assert list(cube.strikes) == pytest.approx([-0.01, 0.0, 0.01])
    assert cube.strikeKind == SwaptionStrikeKind.SpreadFromATM
    assert (cube.vols.n1, cube.vols.n2, cube.vols.n3) == (2, 2, 3)
    assert list(cube.vols.values) == pytest.approx(_CUBE_VALUES)
    assert not cube.vols.quoteIds
    assert cube.atmForwards is None
    assert cube.allowExternalAtm is False
    assert cube.strikeInterpolator == Interpolator.Linear


def test_smile_cube_strike_kind_defaults_to_engine_default_absolute() -> None:
    inner = _smile_cube_inner()
    del inner["strike_kind"]
    cube = _translate(_flat(inner)).payload.payload
    assert cube.strikeKind == SwaptionStrikeKind.Absolute


def test_smile_cube_external_atm_forwards_forwarded_when_present() -> None:
    inner = _smile_cube_inner(
        atm_forwards=_grid([0.02, 0.021, 0.022, 0.023]), allow_external_atm=True
    )
    cube = _roundtrip(_translate(_flat(inner))).payload.payload
    assert cube.allowExternalAtm is True
    assert list(cube.atmForwards.values) == pytest.approx([0.02, 0.021, 0.022, 0.023])


def test_smile_cube_unknown_strike_kind_is_a_422_not_the_default() -> None:
    with pytest.raises(VolSurfaceTranslationError, match="strike_kind"):
        _translate(_flat(_smile_cube_inner(strike_kind="Moneyness")))


def test_smile_cube_tensor_dimension_mismatch_rejects() -> None:
    inner = _smile_cube_inner()
    inner["vols"] = {"n_1": 2, "n_2": 2, "n_3": 3, "values": _CUBE_VALUES[:-1]}
    with pytest.raises(VolSurfaceTranslationError, match="SwaptionVolSmileCubeSpec"):
        _translate(_flat(inner))


@pytest.mark.parametrize(
    "payload",
    [_nested("SwaptionSabrParamsSpec", _sabr_params_inner()), _flat(_sabr_params_inner())],
    ids=["nested", "flat"],
)
def test_sabr_params_translate_and_survive_the_wire(payload: dict[str, Any]) -> None:
    spec = _roundtrip(_translate(payload))
    swaption_vol = spec.payload
    assert swaption_vol.payloadType == SwaptionVolPayload.SwaptionSabrParamsSpec
    sabr = swaption_vol.payload
    assert sabr.base.shape == VolSurfaceShape.SabrParams
    assert len(sabr.expiries) == 2
    assert len(sabr.tenors) == 2
    assert list(sabr.alpha.values) == pytest.approx([0.03, 0.031, 0.032, 0.033])
    assert list(sabr.beta.values) == pytest.approx([0.5] * 4)
    assert list(sabr.rho.values) == pytest.approx([-0.2, -0.25, -0.3, -0.35])
    assert list(sabr.nu.values) == pytest.approx([0.4, 0.45, 0.5, 0.55])
    assert (sabr.nu.nRows, sabr.nu.nCols) == (2, 2)


def test_sabr_params_missing_parameter_grid_rejects() -> None:
    inner = _sabr_params_inner()
    del inner["rho"]
    with pytest.raises(VolSurfaceTranslationError, match="rho"):
        _translate(_flat(inner))


def test_sabr_params_grid_not_matching_axes_rejects() -> None:
    inner = _sabr_params_inner()
    inner["nu"] = {"n_rows": 1, "n_cols": 4, "values": [0.4, 0.45, 0.5, 0.55]}
    with pytest.raises(VolSurfaceTranslationError, match="nu"):
        _translate(_flat(inner))


def test_flat_atm_matrix_body_is_the_matrix_not_the_constant() -> None:
    """The flat body (portal swaption page) with ``shape: AtmMatrix2D`` → matrix payload."""

    inner = {
        "base": {**_BASE, "shape": "AtmMatrix2D", "constant_vol": 0.01},
        "expiries": _EXPIRIES,
        "tenors": _TENORS,
        "vols": _grid([0.2, 0.21, 0.22, 0.23]),
    }
    swaption_vol = _translate(_flat(inner)).payload
    assert swaption_vol.payloadType == SwaptionVolPayload.SwaptionVolAtmMatrixSpec
    assert list(swaption_vol.payload.vols.values) == pytest.approx([0.2, 0.21, 0.22, 0.23])


def test_flat_constant_body_without_shape_stays_constant() -> None:
    swaption_vol = _translate({"base": {**_BASE, "constant_vol": 0.2}}).payload
    assert swaption_vol.payloadType == SwaptionVolPayload.SwaptionVolConstantSpec
    assert swaption_vol.payload.base.constantVol == pytest.approx(0.2)


def test_unknown_payload_type_is_a_422_never_a_constant() -> None:
    payload = _nested("SwaptionVolSomethingSpec", {"base": {**_BASE, "constant_vol": 0.2}})
    with pytest.raises(VolSurfaceTranslationError, match="payload_type"):
        _translate(payload)


def test_unknown_shape_on_flat_body_is_a_422_never_a_constant() -> None:
    payload = {"base": {**_BASE, "shape": "SurfaceFromPrices", "constant_vol": 0.2}}
    with pytest.raises(VolSurfaceTranslationError, match="shape"):
        _translate(payload)


@pytest.mark.parametrize("shape", ["SurfaceFromPrices", "SabrParams"])
def test_equity_unread_shape_is_a_422(shape: str) -> None:
    payload = {"base": {"reference_date": "2025-01-15", "shape": shape, "constant_vol": 0.2}}
    with pytest.raises(VolSurfaceTranslationError, match=shape):
        _translate(payload, kind="BlackVolSpec")


@pytest.mark.parametrize("shape", ["AtmMatrix2D", "SmileCube3D"])
def test_equity_grid_shapes_go_out_as_the_engine_payload(shape: str) -> None:
    # The grid shapes are the engine's own payload (test_translator_equity_vol):
    # sent as stored, never collapsed onto the base's constant vol.
    payload = {
        "base": {"reference_date": "2025-01-15", "shape": shape},
        "expiries": [{"n": 1, "unit": "Years"}],
        "strikes": [100.0],
        "surface_vols": {"n_rows": 1, "n_cols": 1, "values": [0.2]},
    }
    spec = _translate(payload, kind="BlackVolSpec")
    assert spec.payload.base.shape == VolSurfaceShape.__dict__[shape]
    assert list(spec.payload.surfaceVols.values) == [0.2]


@pytest.mark.parametrize("shape", [None, "Constant"])
def test_equity_constant_surface_still_translates(shape: str | None) -> None:
    base: dict[str, Any] = {"reference_date": "2025-01-15", "constant_vol": 0.2}
    if shape is not None:
        base["shape"] = shape
    spec = _translate({"base": base}, kind="BlackVolSpec")
    assert spec.payload.base.constantVol == pytest.approx(0.2)
    assert spec.payload.base.shape == VolSurfaceShape.Constant


# ---------------------------------------------------------------------------
# Swap-index registration for smile-cube / SABR surfaces
# ---------------------------------------------------------------------------


def test_smile_cube_and_sabr_register_their_swap_index_once() -> None:
    specs = [
        _translate(_flat(_smile_cube_inner())),
        _translate(_flat(_sabr_params_inner())),
    ]
    defs = swap_indices_for_vol_surfaces(specs, float_index_id="forwarding_index", overnight=False)
    assert [d.id for d in defs] == ["EUR_SWAP_6M"]
    swap_index = defs[0]
    assert swap_index.floatIndexId == "forwarding_index"
    assert swap_index.kind == SwapIndexKind.IborSwapIndex
    assert (swap_index.floatLeg.floatTenor.n, swap_index.floatLeg.floatTenor.unit) == (
        6,
        TimeUnit.Months,
    )


def test_constant_and_matrix_surfaces_register_no_swap_index() -> None:
    matrix = {
        "base": {**_BASE, "shape": "AtmMatrix2D"},
        "expiries": _EXPIRIES,
        "tenors": _TENORS,
        "vols": _grid([0.2, 0.21, 0.22, 0.23]),
    }
    specs = [_translate({"base": {**_BASE, "constant_vol": 0.2}}), _translate(_flat(matrix))]
    assert swap_indices_for_vol_surfaces(specs, float_index_id="x", overnight=False) == []


def test_supplied_swap_index_is_not_auto_registered() -> None:
    specs = [_translate(_flat(_smile_cube_inner()))]
    defs = swap_indices_for_vol_surfaces(
        specs, float_index_id="x", overnight=False, supplied_ids=frozenset({"EUR_SWAP_6M"})
    )
    assert defs == []


def test_unknown_swap_index_on_a_smile_cube_is_a_422() -> None:
    payload = {**_flat(_smile_cube_inner()), "swap_index_id": "XYZ_SWAP"}
    with pytest.raises(VolSurfaceTranslationError, match="XYZ_SWAP"):
        swap_indices_for_vol_surfaces([_translate(payload)], float_index_id="x", overnight=False)


# ---------------------------------------------------------------------------
# Swap index of a Hull-White model calibrated in the request
# ---------------------------------------------------------------------------


def _hw_calibrated_model(swap_index_id: str = "EUR_SWAP_6M") -> ModelSpecT:
    return translate_model(
        ResolvedSwaptionModel(
            id=None,
            name="hw-calibrated",
            kind="HullWhiteLattice",
            payload={
                "param_mode": "Calibrate",
                "hw_calibration": {
                    "swaption_vol_id": "vol",
                    "discount_curve_id": "disc",
                    "forwarding_curve_id": "fwd",
                    "swap_index_id": swap_index_id,
                    "expiries": [{"n": 1, "unit": "Years"}],
                    "tenors": [{"n": 5, "unit": "Years"}],
                },
            },
        )
    )


def test_hw_calibration_basket_registers_its_swap_index_on_a_constant_surface() -> None:
    """A constant surface registers nothing; the calibrated model's basket index is registered."""

    specs = [_translate({"base": {**_BASE, "constant_vol": 0.2}})]
    defs = swap_indices_for_vol_surfaces(
        specs, float_index_id="EURIBOR_6M", overnight=False, model_specs=[_hw_calibrated_model()]
    )
    assert [d.id for d in defs] == ["EUR_SWAP_6M"]
    assert defs[0].floatIndexId == "EURIBOR_6M"


def test_hw_calibration_and_cube_share_one_swap_index() -> None:
    specs = [_translate(_flat(_smile_cube_inner()))]
    defs = swap_indices_for_vol_surfaces(
        specs, float_index_id="EURIBOR_6M", overnight=False, model_specs=[_hw_calibrated_model()]
    )
    assert [d.id for d in defs] == ["EUR_SWAP_6M"]


def test_unknown_hw_calibration_swap_index_is_a_422() -> None:
    with pytest.raises(ModelTranslationError) as excinfo:
        swap_indices_for_vol_surfaces(
            [],
            float_index_id="EURIBOR_6M",
            overnight=False,
            model_specs=[_hw_calibrated_model("XYZ_SWAP")],
        )
    assert excinfo.value.details == [
        {
            "model": "hw-calibrated",
            "field": "hw_calibration.swap_index_id",
            "swap_index_id": "XYZ_SWAP",
        }
    ]
