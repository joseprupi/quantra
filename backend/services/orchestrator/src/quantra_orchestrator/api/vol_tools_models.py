"""Typed request models for the IR-vol utility routes (``api/vol_tools.py``).

These document exactly what the portal's Vol Workbench and Swaption Models
pages send (``pages/market-data/VolWorkbench.tsx``,
``pages/market-data/volPricingContext.ts``, ``lib/storage/volSurfacePayload.ts``,
``pages/models/SwaptionModels.tsx``) so the generated OpenAPI types protect the
portal instead of ``dict[str, Any]``.

Contract summary (``pricing``):

* ``as_of_date`` — ISO date; every quote (curve points, vol base, vol grid
  cells, ``quotes[]``) is resolved from market data at this date.
* ``curves[]`` — the pricing-path curve shape (inline values and/or
  ``quote_id`` points), passed through to the shared translator.
* ``indices[]`` — engine-shaped ``IndexDef`` objects (``id``, ``index_type``
  Ibor | Overnight, ``tenor``, ``fixing_days``, ``calendar``,
  ``business_day_convention``, ``day_counter``, ``end_of_month``,
  ``currency``). Registered verbatim under ``rates.indices`` so a swap index's
  ``float_index_id`` or a curve helper can reference a user index.
* ``quotes[]`` — quote ids the request depends on. Each is resolved
  server-side from market data at ``as_of_date`` together with the curve /
  surface quote ids (one batch); a client ``value`` is accepted for
  compatibility and IGNORED (resolved server-side). A quote missing from market data is
  a 422 instead of a silently used client number.
* ``swap_indices[]`` — engine-native ``SwapIndexDef``: ``fixed_leg`` /
  ``float_leg`` with ``fixed_*`` / ``float_*`` keys (the legacy ``fixed`` /
  ``float`` with un-prefixed keys is still accepted). Absent conventions take
  the documented defaults (Annual / Thirty360 / 6M / TARGET /
  ModifiedFollowing / Forward); an unknown enum name is a 422, never a silent
  default.
* ``vol_surfaces[]`` — ``{id, payload_type, payload}``; the surface kind comes
  from ``payload_type`` (``kind`` is accepted as an alias). Grids
  (``{n_rows, n_cols, values, quote_ids?}`` /
  ``{n_1, n_2, n_3, values, quote_ids?}``) may link cells to market data with a
  parallel ``quote_ids`` array (``""`` / ``null`` = inline cell); linked cells
  are resolved server-side (a missing quote is a 422 naming the cell, never 0).
* ``models[]`` — ``{id, kind?, payload_type?, payload: {model_type?, ...}}``.
"""

from __future__ import annotations

from typing import Any, Literal

from pydantic import AliasChoices, BaseModel, ConfigDict, Field, field_validator

from quantra_common.engine_client._generated.quantra.enums.BusinessDayConvention import (
    BusinessDayConvention,
)
from quantra_common.engine_client._generated.quantra.enums.Calendar import Calendar
from quantra_common.engine_client._generated.quantra.enums.DateGenerationRule import (
    DateGenerationRule,
)
from quantra_common.engine_client._generated.quantra.enums.DayCounter import DayCounter
from quantra_common.engine_client._generated.quantra.enums.Frequency import Frequency

TIME_UNIT_BY_NAME: dict[str, int] = {
    "Days": 0,
    "Weeks": 7,
    "Months": 5,
    "Years": 8,
}

EnumValue = str | int


def _check_enum(enum_cls: type, value: EnumValue | None, field: str) -> EnumValue | None:
    """Reject an enum member name the engine does not know (never default silently)."""

    if value is None:
        return None
    if isinstance(value, bool):
        raise ValueError(f"{field}: expected an enum member name, got a boolean")
    if isinstance(value, int):
        members = {v for k, v in vars(enum_cls).items() if not k.startswith("_")}
        if value not in members:
            raise ValueError(f"{field}: {value} is not a valid {enum_cls.__name__} value")
        return value
    if not isinstance(getattr(enum_cls, value, None), int):
        raise ValueError(f"{field}: {value!r} is not a valid {enum_cls.__name__} member name")
    return value


class Tenor(BaseModel):
    """A ``{n, unit}`` tenor (unit is a QuantLib TimeUnit name)."""

    model_config = ConfigDict(extra="forbid")

    n: int
    unit: Literal["Days", "Weeks", "Months", "Years"] = "Years"


# ---------------------------------------------------------------------------
# Swap index
# ---------------------------------------------------------------------------


class SwapIndexFixedLeg(BaseModel):
    """Fixed-leg conventions of a swap index (engine ``SwapIndexFixedLegSpec``).

    Engine-native ``fixed_*`` keys; the legacy un-prefixed keys (``frequency``,
    ``day_counter``, ``calendar``, ``business_day_convention``,
    ``termination_date_convention``, ``date_generation_rule``,
    ``end_of_month``) are accepted as aliases.
    """

    model_config = ConfigDict(extra="forbid", populate_by_name=True)

    fixed_frequency: EnumValue | None = Field(
        default=None,
        validation_alias=AliasChoices("fixed_frequency", "frequency"),
        description="Frequency member name. Default Annual.",
    )
    fixed_day_counter: EnumValue | None = Field(
        default=None,
        validation_alias=AliasChoices("fixed_day_counter", "day_counter"),
        description="DayCounter member name. Default Thirty360.",
    )
    fixed_calendar: EnumValue | None = Field(
        default=None,
        validation_alias=AliasChoices("fixed_calendar", "calendar"),
        description="Calendar member name. Default: the swap index calendar, else TARGET.",
    )
    fixed_bdc: EnumValue | None = Field(
        default=None,
        validation_alias=AliasChoices("fixed_bdc", "business_day_convention"),
        description="BusinessDayConvention member name. Default ModifiedFollowing.",
    )
    fixed_term_bdc: EnumValue | None = Field(
        default=None,
        validation_alias=AliasChoices("fixed_term_bdc", "termination_date_convention"),
        description="Termination BusinessDayConvention. Default ModifiedFollowing.",
    )
    fixed_date_rule: EnumValue | None = Field(
        default=None,
        validation_alias=AliasChoices("fixed_date_rule", "date_generation_rule"),
        description="DateGenerationRule member name. Default Forward.",
    )
    fixed_eom: bool | None = Field(
        default=None,
        validation_alias=AliasChoices("fixed_eom", "end_of_month"),
        description="End-of-month rule. Default false.",
    )

    @field_validator("fixed_frequency")
    @classmethod
    def _frequency(cls, v: EnumValue | None) -> EnumValue | None:
        return _check_enum(Frequency, v, "fixed_frequency")

    @field_validator("fixed_day_counter")
    @classmethod
    def _day_counter(cls, v: EnumValue | None) -> EnumValue | None:
        return _check_enum(DayCounter, v, "fixed_day_counter")

    @field_validator("fixed_calendar")
    @classmethod
    def _calendar(cls, v: EnumValue | None) -> EnumValue | None:
        return _check_enum(Calendar, v, "fixed_calendar")

    @field_validator("fixed_bdc", "fixed_term_bdc")
    @classmethod
    def _bdc(cls, v: EnumValue | None) -> EnumValue | None:
        return _check_enum(BusinessDayConvention, v, "fixed_bdc")

    @field_validator("fixed_date_rule")
    @classmethod
    def _rule(cls, v: EnumValue | None) -> EnumValue | None:
        return _check_enum(DateGenerationRule, v, "fixed_date_rule")


class SwapIndexFloatLeg(BaseModel):
    """Floating-leg conventions of a swap index (engine ``SwapIndexFloatLegSpec``).

    Engine-native ``float_*`` keys; legacy ``tenor`` / ``calendar`` /
    ``business_day_convention`` / ``termination_date_convention`` /
    ``date_generation_rule`` / ``end_of_month`` are aliases. An OIS swap index
    sends ``float_tenor`` ``{n: 1, unit: Days}``.
    """

    model_config = ConfigDict(extra="forbid", populate_by_name=True)

    float_tenor: Tenor | None = Field(
        default=None,
        validation_alias=AliasChoices("float_tenor", "tenor"),
        description="Float leg payment tenor. Default 6 Months.",
    )
    float_calendar: EnumValue | None = Field(
        default=None,
        validation_alias=AliasChoices("float_calendar", "calendar"),
        description="Calendar member name. Default: the swap index calendar, else TARGET.",
    )
    float_bdc: EnumValue | None = Field(
        default=None,
        validation_alias=AliasChoices("float_bdc", "business_day_convention"),
        description="BusinessDayConvention member name. Default ModifiedFollowing.",
    )
    float_term_bdc: EnumValue | None = Field(
        default=None,
        validation_alias=AliasChoices("float_term_bdc", "termination_date_convention"),
        description="Termination BusinessDayConvention. Default ModifiedFollowing.",
    )
    float_date_rule: EnumValue | None = Field(
        default=None,
        validation_alias=AliasChoices("float_date_rule", "date_generation_rule"),
        description="DateGenerationRule member name. Default Forward.",
    )
    float_eom: bool | None = Field(
        default=None,
        validation_alias=AliasChoices("float_eom", "end_of_month"),
        description="End-of-month rule. Default false.",
    )

    @field_validator("float_calendar")
    @classmethod
    def _calendar(cls, v: EnumValue | None) -> EnumValue | None:
        return _check_enum(Calendar, v, "float_calendar")

    @field_validator("float_bdc", "float_term_bdc")
    @classmethod
    def _bdc(cls, v: EnumValue | None) -> EnumValue | None:
        return _check_enum(BusinessDayConvention, v, "float_bdc")

    @field_validator("float_date_rule")
    @classmethod
    def _rule(cls, v: EnumValue | None) -> EnumValue | None:
        return _check_enum(DateGenerationRule, v, "float_date_rule")


class SwapIndexInput(BaseModel):
    """An inline swap-index definition (engine ``SwapIndexDef``).

    The swaption surface (``payload.swap_index_id``), the sampling queries and
    the HW calibration reference it by ``id``; the engine builds the per-node
    ATM forward swaps from these leg conventions.
    """

    model_config = ConfigDict(extra="forbid", populate_by_name=True)

    id: str | None = Field(default=None, description="Swap index id. Default EUR_SWAP_6M.")
    kind: Literal["IborSwapIndex", "OisSwapIndex"] | None = Field(
        default=None, description="Default IborSwapIndex."
    )
    float_index_id: str | None = Field(
        default=None,
        description=(
            "Id of the float IndexDef (``pricing.indices`` or a known catalog index). "
            "Default ``forwarding_index``."
        ),
    )
    spot_days: int | None = Field(default=None, description="Default 2.")
    calendar: EnumValue | None = Field(default=None, description="Default TARGET.")
    business_day_convention: EnumValue | None = Field(
        default=None, description="Default ModifiedFollowing."
    )
    end_of_month: bool | None = Field(default=None, description="Default false.")
    fixed_leg: SwapIndexFixedLeg = Field(
        default_factory=SwapIndexFixedLeg,
        validation_alias=AliasChoices("fixed_leg", "fixed"),
    )
    float_leg: SwapIndexFloatLeg = Field(
        default_factory=SwapIndexFloatLeg,
        validation_alias=AliasChoices("float_leg", "float"),
    )

    @field_validator("calendar")
    @classmethod
    def _calendar(cls, v: EnumValue | None) -> EnumValue | None:
        return _check_enum(Calendar, v, "calendar")

    @field_validator("business_day_convention")
    @classmethod
    def _bdc(cls, v: EnumValue | None) -> EnumValue | None:
        return _check_enum(BusinessDayConvention, v, "business_day_convention")


# ---------------------------------------------------------------------------
# Pricing block
# ---------------------------------------------------------------------------


class IndexInput(BaseModel):
    """An engine-shaped ``IndexDef`` registered verbatim under ``rates.indices``."""

    model_config = ConfigDict(extra="allow")

    id: str = Field(description="Index id curve helpers / swap indices reference.")
    index_type: str | None = Field(default=None, description="Ibor | Overnight.")


class QuoteInput(BaseModel):
    """A quote the request depends on; its value is resolved from market data."""

    model_config = ConfigDict(extra="forbid", populate_by_name=True)

    id: str = Field(
        validation_alias=AliasChoices("id", "canonical_id"),
        description="Market-data canonical id.",
    )
    kind: str | None = Field(default=None, description="Metadata only (e.g. Rate).")
    quote_type: str | None = Field(default=None, description="Metadata only.")
    value: float | None = Field(
        default=None,
        description=(
            "IGNORED. Accepted for compatibility only: quote values are always "
            "resolved server-side from market data at ``pricing.as_of_date``."
        ),
    )


SurfaceKind = Literal[
    "SwaptionVolSpec", "BlackVolSpec", "OptionletVolSpec", "SviVolSpec", "SsviVolSpec"
]


class VolSurfaceInput(BaseModel):
    """One vol surface: ``{id, payload_type, payload}``.

    ``payload_type`` is the surface kind (``SwaptionVolSpec`` | ``BlackVolSpec`` |
    ``SviVolSpec`` | ``SsviVolSpec``; ``OptionletVolSpec`` is rejected with a typed
    422). Equity payloads are the engine's own shape (what
    ``/v1/calibrate-vol-surface`` returns). ``kind`` is accepted as
    an alias; when both are present they must agree. Neither present → the
    legacy default ``SwaptionVolSpec``.

    A swaption ``payload`` is ``{swap_index_id, payload_type: <inner spec>,
    payload: {base, expiries, tenors, ...}}`` (or the flat inner body). Grid
    cells link to market data through a ``quote_ids`` array parallel to
    ``values``.
    """

    model_config = ConfigDict(extra="forbid")

    id: str | None = None
    name: str | None = None
    payload_type: SurfaceKind | None = None
    kind: SurfaceKind | None = Field(default=None, description="Alias of ``payload_type``.")
    payload: dict[str, Any] = Field(default_factory=dict)


class ModelInput(BaseModel):
    """An inline swaption model (Hull-White)."""

    model_config = ConfigDict(extra="forbid")

    id: str | None = None
    name: str | None = None
    kind: str | None = Field(
        default=None, description="IrModelType member name. Default ``payload.model_type``."
    )
    payload_type: str | None = Field(
        default=None, description="Envelope tag (``SwaptionModelSpec``); not the model kind."
    )
    payload: dict[str, Any] = Field(default_factory=dict)


class PricingInput(BaseModel):
    """The inline ``pricing`` block the vol tools translate server-side."""

    model_config = ConfigDict(extra="forbid")

    as_of_date: str | None = Field(
        default=None, description="ISO date. Quotes are resolved at this date. Default today."
    )
    curves: list[dict[str, Any]] = Field(default_factory=list)
    indices: list[IndexInput] = Field(default_factory=list)
    quotes: list[QuoteInput] = Field(default_factory=list)
    swap_indices: list[SwapIndexInput] = Field(default_factory=list)
    vol_surfaces: list[VolSurfaceInput] = Field(default_factory=list)
    models: list[ModelInput] = Field(default_factory=list)


# ---------------------------------------------------------------------------
# Route bodies
# ---------------------------------------------------------------------------


class VolSampleQuery(BaseModel):
    """One vol-surface sampling query (engine ``VolQuerySpec``).

    Rich (portal / engine-native) shape: ``expiry_grid`` / ``tenor_grid`` /
    ``strike_grid`` objects + ``output_mode`` / ``options`` / slice params. The
    legacy flat shape (``expiry_tenors`` / ``swap_tenors`` / ``strikes`` /
    ``strike_axis``) is still accepted; the rich shape wins where both are set.
    """

    model_config = ConfigDict(extra="forbid")

    vol_id: str = Field(description="Id of the vol surface to sample.")
    surface_type: Literal["Swaption", "Optionlet", "EquityBlack"] = "Swaption"
    swap_index_id: str | None = None
    discounting_curve_id: str | None = None
    forwarding_curve_id: str | None = None

    expiry_grid: dict[str, Any] | None = Field(
        default=None,
        description="``{grid_type: TenorGrid|RangeGrid, grid: {...}}``.",
    )
    tenor_grid: dict[str, Any] | None = None
    strike_grid: dict[str, Any] | None = Field(
        default=None,
        description="``{axis: Absolute|AbsoluteStrike|SpreadFromATM, strikes: [..]}``.",
    )
    output_mode: Literal["Cube", "SmileSlice", "TermSlice", "ExpirySlice"] | None = None
    options: dict[str, Any] | None = Field(
        default=None,
        description="``{allow_extrapolation?, max_points?, strict?, calendar?, ...}``.",
    )
    slice_expiry_index: int | None = None
    slice_tenor_index: int | None = None
    slice_strike: float | None = None
    slice_strike_is_set: bool | None = None

    expiry_tenors: list[Tenor] = Field(default_factory=list)
    swap_tenors: list[Tenor] = Field(default_factory=list)
    strikes: list[float] = Field(default_factory=list)
    strike_axis: Literal["Absolute", "AbsoluteStrike", "SpreadFromATM"] = Field(default="Absolute")


class VolSampleRequest(BaseModel):
    """``POST /v1/vol-surfaces/sample`` body."""

    model_config = ConfigDict(extra="forbid")

    pricing: PricingInput
    queries: list[VolSampleQuery] = Field(
        min_length=1, description="At least one query (the surface to sample and its grids)."
    )
    include_diagnostics: bool = False


class CalibrateVolRequest(BaseModel):
    """``POST /v1/calibrate-swaption-vol`` body."""

    model_config = ConfigDict(extra="forbid")

    pricing: PricingInput
    vol_id: str
    discounting_curve_id: str
    forwarding_curve_id: str


class CalibrationSpec(BaseModel):
    """Hull-White calibration settings (engine ``SwaptionHwCalibrationSpec``)."""

    model_config = ConfigDict(extra="forbid")

    swaption_vol_id: str
    discount_curve_id: str
    forwarding_curve_id: str
    swap_index_id: str | None = None
    expiries: list[Tenor] = Field(default_factory=list)
    tenors: list[Tenor] = Field(default_factory=list)
    calibrate_a: bool = True
    calibrate_sigma: bool = True
    a_init: float = 0.03
    sigma_init: float = 0.01
    a_lower: float | None = Field(
        default=None,
        gt=0,
        description="Lower bound on a during a joint fit (engine default 0.001).",
    )
    a_upper: float | None = Field(
        default=None,
        gt=0,
        description="Upper bound on a during a joint fit (engine default 1.0).",
    )
    max_iterations: int = 200
    function_evaluations: int = 1000
    end_criteria_eps: float = 1e-8


class CalibrateModelRequest(BaseModel):
    """``POST /v1/calibrate-swaption-model`` body."""

    model_config = ConfigDict(extra="forbid")

    pricing: PricingInput
    model_id: str
    calibration: CalibrationSpec


class CalibrateModelResponse(BaseModel):
    """``POST /v1/calibrate-swaption-model`` response."""

    model_id: str | None
    hw_a: float
    hw_sigma: float
    rmse: float
    num_helpers: int
    grid_rows: int
    grid_cols: int
    grid_points: int
    a_flatness: float | None = Field(
        default=None,
        description=(
            "1 - rmse / max(rmse(2a), rmse(a/2)); 0 = objective flat in a. "
            "Absent for a sigma-only fit."
        ),
    )
    a_poorly_identified: bool | None = Field(
        default=None,
        description="True when a_flatness < 0.01. Present iff calibrate_a.",
    )


__all__ = [
    "TIME_UNIT_BY_NAME",
    "CalibrateModelRequest",
    "CalibrateModelResponse",
    "CalibrateVolRequest",
    "CalibrationSpec",
    "IndexInput",
    "ModelInput",
    "PricingInput",
    "QuoteInput",
    "SwapIndexFixedLeg",
    "SwapIndexFloatLeg",
    "SwapIndexInput",
    "Tenor",
    "VolSampleQuery",
    "VolSampleRequest",
    "VolSurfaceInput",
]
