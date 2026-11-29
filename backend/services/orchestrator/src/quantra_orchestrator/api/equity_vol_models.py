"""Request models of the equity-vol routes (``api/equity_vol.py``).

The engine-owned blocks (``filter``, ``forwards``, ``output_grid``, ``svi``,
``ssvi``, ``checks``, ``simulation``, ``bands``, an inline ``sheet`` or
surface payload) are taken in the ENGINE's JSON shape and passed through
unchanged: the platform checks their structure against the engine schema
(unknown field / wrong type → typed 422 naming the path) and lets the engine
validate their values. Everything the platform resolves itself (the sheet
reference, curves, the spot, a saved surface) has a typed field here.
"""

from __future__ import annotations

from datetime import date
from typing import Any, Literal, Self
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, PrivateAttr, model_validator

from quantra_orchestrator.api.vol_tools_models import IndexInput
from quantra_orchestrator.pricing.equity_options.models import CurveRef

FitMethod = Literal["AndreasenHuge", "SviPerExpiry", "Ssvi"]
QuoteWeighting = Literal["Uniform", "Vega", "BidAsk"]
EquityVolKind = Literal["BlackVolSpec", "SviVolSpec", "SsviVolSpec"]


class SheetRef(BaseModel):
    """A sheet built server-side from the option-quote table."""

    model_config = ConfigDict(extra="forbid")

    underlying: str = Field(min_length=1, description="Table symbol, e.g. ``^SPX``.")
    quote_date: date
    snapshot: Literal["eod", "1545"] = "eod"
    root: str | None = Field(default=None, description="e.g. ``SPX`` (monthlies) or ``SPXW``.")
    min_days_to_expiry: int | None = Field(default=None, ge=0)
    underlying_id: str | None = Field(
        default=None, description="Engine id of the underlying; default ``^SPX`` → ``SPX``."
    )


class EquityVolMarket(BaseModel):
    """What every equity-vol route resolves: the sheet, the spot, the curves."""

    model_config = ConfigDict(extra="forbid")

    sheet_ref: SheetRef | None = Field(
        default=None, description="Sheet from the option-quote table (exclusive with ``sheet``)."
    )
    sheet: dict[str, Any] | None = Field(
        default=None,
        description=(
            "Inline engine ``OptionQuoteSheet`` (e.g. the ``sheet`` of "
            "``POST /v1/option-quotes/sheet/parse``); needs ``as_of_date`` and a spot."
        ),
    )
    as_of_date: date | None = Field(
        default=None, description="Required with an inline sheet; default the sheet's quote date."
    )
    spot: float | None = Field(
        default=None,
        gt=0,
        description=(
            "Spot override. Default: the table rows' underlying bid/ask mid, else the "
            "stored index close at the quote date (OPTION_SPOT_INDEX_SERIES)."
        ),
    )
    spot_quote_id: str | None = Field(
        default=None,
        description="Market-data series of the spot, resolved at ``as_of_date`` (overrides).",
    )
    currency: str = Field(default="USD", min_length=3, max_length=3)
    discounting_curve: CurveRef = Field(
        description="Saved curve ``{id}`` or an inline curve; resolved like pricing (MD quotes)."
    )
    indices: list[IndexInput] = Field(
        default_factory=list,
        description="Index definitions the discounting curve's helpers reference (verbatim).",
    )
    filter: dict[str, Any] | None = Field(default=None, description="Engine ``QuoteFilter``.")

    @model_validator(mode="after")
    def _one_sheet(self) -> Self:
        if (self.sheet_ref is None) == (self.sheet is None):
            msg = "Give exactly one of ``sheet_ref`` or ``sheet``."
            raise ValueError(msg)
        if self.sheet is not None and self.as_of_date is None:
            msg = "An inline ``sheet`` needs ``as_of_date``."
            raise ValueError(msg)
        if self.sheet is not None and self.spot is None and self.spot_quote_id is None:
            msg = "An inline ``sheet`` needs ``spot`` or ``spot_quote_id``."
            raise ValueError(msg)
        return self


class CalibrateForwardsRequest(EquityVolMarket):
    """``POST /v1/calibrate-implied-forwards``."""

    dividend_curve_id: str | None = Field(
        default=None, description="Id of the returned dividend curve; default ``<id>_DIV_IMPLIED``."
    )


class CalibrateSurfaceRequest(EquityVolMarket):
    """``POST /v1/calibrate-vol-surface``."""

    method: FitMethod = Field(
        default="Ssvi",
        description=(
            "Fit method; default ``Ssvi`` (eSSVI slices: free of static arbitrage by "
            "construction, the engine's default since 0.16.11)."
        ),
    )
    weighting: QuoteWeighting | None = Field(
        default=None,
        description=(
            "Weight of each used quote in the fit, the same for the three methods "
            "(engine ``CalibrateVolSurfaceRequest.weighting``): ``Uniform`` 1, ``Vega`` "
            "(engine default) the Black vega, ``BidAsk`` 1 / spread² in vol units. "
            "Replaces ``ssvi.weighting`` (deprecated: still accepted and moved here)."
        ),
    )
    forwards: list[dict[str, Any]] | None = Field(
        default=None,
        description="The ``expiries`` of a calibrate-implied-forwards result, pasted as is.",
    )
    output_grid: dict[str, Any] | None = Field(
        default=None, description="Engine ``VolSurfaceOutputGrid``."
    )
    vol_surface_id: str | None = Field(
        default=None, description="Id of the returned spec; default ``<id>_VOL``."
    )
    svi: dict[str, Any] | None = Field(default=None, description="Engine ``SviFitOptions``.")
    ssvi: dict[str, Any] | None = Field(
        default=None,
        description=(
            "Engine ``SsviFitOptions`` (``max_abs_log_moneyness``). A ``weighting`` key "
            "here is deprecated: it is moved to the top-level ``weighting``."
        ),
    )
    _deprecations: list[str] = PrivateAttr(default_factory=list)

    @model_validator(mode="after")
    def _move_ssvi_weighting(self) -> Self:
        """Engine 0.16.11 moved ``ssvi.weighting`` to the top-level ``weighting``."""

        if self.ssvi is None or "weighting" not in self.ssvi:
            return self
        old = self.ssvi["weighting"]
        if old not in ("Uniform", "Vega", "BidAsk"):
            msg = "``ssvi.weighting`` must be one of Uniform, Vega, BidAsk."
            raise ValueError(msg)
        if self.weighting is not None and self.weighting != old:
            msg = (
                f"``ssvi.weighting`` ({old}) conflicts with ``weighting`` ({self.weighting}); "
                "send only the top-level ``weighting``."
            )
            raise ValueError(msg)
        self.weighting = old
        rest = {k: v for k, v in self.ssvi.items() if k != "weighting"}
        self.ssvi = rest or None
        self._deprecations.append(
            "ssvi.weighting is deprecated (engine 0.16.11): moved to the top-level "
            f"weighting ({old}); send weighting instead."
        )
        return self

    @property
    def deprecations(self) -> list[str]:
        """Deprecation notes for the response (e.g. ``ssvi.weighting`` moved)."""

        return list(self._deprecations)


class SurfaceRef(BaseModel):
    """The surface under test: a saved vol surface or an inline engine payload."""

    model_config = ConfigDict(extra="forbid")

    id: UUID | None = Field(default=None, description="``app.vol_surfaces`` row.")
    kind: EquityVolKind | None = Field(default=None, description="Inline: the payload type.")
    payload: dict[str, Any] | None = Field(
        default=None, description="Inline: the engine payload (e.g. a calibrate result spec)."
    )
    name: str | None = None

    @model_validator(mode="after")
    def _one_source(self) -> Self:
        if self.id is None and (self.kind is None or self.payload is None):
            msg = "Give a saved surface ``id`` or an inline ``kind`` + ``payload``."
            raise ValueError(msg)
        if self.id is not None and self.payload is not None:
            msg = "Give ``id`` or an inline ``payload``, not both."
            raise ValueError(msg)
        return self


class ValidateSurfaceRequest(EquityVolMarket):
    """``POST /v1/validate-vol-surface``."""

    surface: SurfaceRef
    dividend_curve: CurveRef | None = Field(
        default=None,
        description="Saved / inline dividend curve of the underlying (exclusive with the spec).",
    )
    dividend_curve_spec: dict[str, Any] | None = Field(
        default=None,
        description=(
            "Engine ``TermStructure``: the ``dividend_curve_spec`` of a "
            "calibrate-implied-forwards result. Without any dividend curve the "
            "underlying gets a flat 0 % one, so pass ``forwards`` then."
        ),
    )
    forwards: list[dict[str, Any]] | None = None
    checks: dict[str, Any] | None = Field(
        default=None,
        description=(
            "Engine ``VolSurfaceValidationChecks``: ``fit``, ``arbitrage``, "
            "``simulation`` and ``arbitrage_grid`` (with ``arbitrage``: also return "
            "every point of the local vol scan as ``result.arbitrage.local_vol_grid``; "
            "default false, the engine 400s it without ``arbitrage``)."
        ),
        examples=[{"fit": True, "arbitrage": True, "arbitrage_grid": True}],
    )
    simulation: dict[str, Any] | None = Field(
        default=None, description="Engine ``MonteCarloSpec``."
    )
    bands: dict[str, Any] | None = Field(
        default=None, description="Engine ``VolSurfaceValidationBands``."
    )

    @model_validator(mode="after")
    def _one_dividend_curve(self) -> Self:
        if self.dividend_curve is not None and self.dividend_curve_spec is not None:
            msg = "Give ``dividend_curve`` or ``dividend_curve_spec``, not both."
            raise ValueError(msg)
        return self


__all__ = [
    "CalibrateForwardsRequest",
    "CalibrateSurfaceRequest",
    "EquityVolKind",
    "EquityVolMarket",
    "FitMethod",
    "QuoteWeighting",
    "SheetRef",
    "SurfaceRef",
    "ValidateSurfaceRequest",
]
