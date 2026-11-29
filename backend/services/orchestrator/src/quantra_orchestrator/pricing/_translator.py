"""Resolved-input → FlatBuffers ``Pricing`` translator.

This module is the faithful request-assembly layer: it consumes the
products' already-resolved Pydantic shapes (curves with quote ids still
attached, plus the ``canonical_id → value`` map market-data resolution
produced) and builds the engine's strongly-typed FlatBuffers ``Pricing``
graph from them — substituting quote values server-side so the engine
never sees a quote id.

Ground rules:

* Production request assembly builds ``Pricing`` from a typed
  :class:`ResolvedMarketData`; the ``build_canonical_*`` helpers survive
  only as test fixtures / defaults.
* :class:`ResolvedMarketData` reaches ``price_<product>_batch`` by
  route-closure capture, not via ``EngineBatch.shared_inputs``. See the
  "route-scope capture" note below.
* Per-trade curve references honor the resolved entity ids
  (``app.curves`` UUID as text, or the inline name), never ``CANONICAL_*``.
  :func:`resolved_curve_id` is the single id-derivation site.
* ``md_resolution`` resolves (``canonical_id → value``); the translator
  substitutes into the FB graph and drops ``quote_id``. A ``quote_id``
  with no resolved value raises :class:`QuoteResolutionError` (mapped to
  the product's ``*_quote_resolution_failed`` 422 by the caller); the
  translator never leaves a ``quote_id`` in the wire payload nor
  substitutes a default for an unresolved quote.
* Storage is loose; translation is strict on the helper / surface *kind*
  (an unknown kind rejects rather than falling back) and on the value
  source. The rates-curve and swaption vol-surface *minimal translatable
  contracts* below spell this out.

Route-scope capture (future-proofing, do not refactor now)
----------------------------------------------------------
:class:`ResolvedMarketData` is captured **once per request** at route scope
and passed into ``build_<product>_request(..., resolved=...)``. That is
correct for the ``OneTradePerCall`` policy and for the reserved
``group_by_<shared-bundle>`` policies, where every trade in a batch
shares one resolved bundle. A *portfolio* policy that batches trades
across **different** curve sets would need ``ResolvedMarketData`` keyed per
:class:`~quantra_orchestrator.pricing.concurrency.EngineBatch`, not per route.
Do not bake in a route-only assumption that blocks that — but do not build for
it here either.

Rates-curve minimal translatable contract
-----------------------------------------
Per curve (read off the product's ``ResolvedCurve``):

* ``id`` / ``name`` — the per-trade reference id. ``ResolvedCurve``
  always carries a ``name`` so an id is always derivable; never required to
  reject.
* ``reference_date`` — the curve's bootstrap reference date. Falls back to the
  request ``as_of`` when absent.
* ``day_counter`` (curve metadata) / ``body.interpolator`` /
  ``body.bootstrap_trait`` — read by FB enum *member name* when present and
  recognised; otherwise the documented default
  (``Actual365Fixed`` / ``LogLinear`` / ``Discount``). These are loose
  metadata; they never reject.

Per point (the strict part):

* ``point_type`` (**required**) — the helper kind discriminator. Missing or
  not on :data:`_HELPER_SPECS` → :class:`UnknownHelperKindError` (→ 422). No
  canonical fallback. A kind seen in the wild that is not mapped
  has to be added to the mapping in code; nothing guesses a translation.
* a **value source** (**required**) — either a ``quote_id`` that resolves
  against the MD map, or an inline value (``rate`` / ``price`` /
  ``futures_price``). An unresolved ``quote_id`` → :class:`QuoteResolutionError`
  (→ 422); neither present → :class:`CurveTranslationError` (→ 422).
* the structural fields each kind needs to bootstrap (tenor / dates) —
  **required**; missing → :class:`CurveTranslationError` (→ 422).
* the convention fields (calendar / day-counter / BDC / fixing days /
  frequencies) — read by FB enum member name when present, documented default
  otherwise. The live portal always sends these; the defaults are a
  robustness fallback for loose storage.
* any **extra** field is preserved-but-ignored (forward-compat).

Helper-kind map (the kinds the portal actually writes)
------------------------------------------------------
Enumerated from the portal's ``CurvePoint`` union and its
quote-substitution target fields:

================  ================  ===================================
portal point_type FB ``Point`` kind quote-substitution target field
================  ================  ===================================
DepositHelper     DepositHelper     ``rate``
SwapHelper        SwapHelper        ``rate``
FRAHelper         FRAHelper         ``rate``
FutureHelper      FutureHelper      ``futures_price`` (``rate`` if present)
BondHelper        BondHelper        ``price`` (``rate`` if present)
OISHelper         OISHelper         ``rate``
DatedOISHelper    DatedOISHelper    ``rate``
FxSwapHelper      FxSwapHelper      ``fx_points``   (engine >= 0.9.0)
CrossCcyBasisHelper CrossCcyBasisHelper ``spread`` (engine >= 0.9.0)
================  ================  ===================================

The two FX-implied helpers (``FxSwapHelper`` / ``CrossCcyBasisHelper``, engine
0.9.0 ``docs/http-api.md`` sections "FX swap helper" / "Cross-currency basis
helper") reference an FX spot by id (``fx_spot``, an entry of ``Pricing.fx.spots``
built from :attr:`ResolvedMarketData.fx_spots`) and one or more other curves of
the request by ``{"id": ...}`` (``collateral_curve`` / the forwarding and discount
curves) — the engine orders the bootstrap by those dependencies. The FB ``Point``
union additionally defines ``TenorBasisSwapHelper`` (still ``501`` engine-side);
it is intentionally **not** mapped and rejects as an unknown kind.
Inflation helpers (``ZeroCouponInflationSwapHelper`` /
``YearOnYearInflationSwapHelper``) live on inflation curves and are handled
in the inflation section below.
"""

from __future__ import annotations

import functools
from calendar import monthrange
from collections import OrderedDict
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
from datetime import date, timedelta
from enum import StrEnum
from math import isfinite
from typing import Any, Final, Protocol, TypeVar, cast
from uuid import UUID

from quantra_common.engine_client import fb_json
from quantra_common.engine_client._generated.quantra.BlackVolBaseSpec import (
    BlackVolBaseSpecT,
)
from quantra_common.engine_client._generated.quantra.BlackVolSpec import BlackVolSpecT
from quantra_common.engine_client._generated.quantra.BondHelper import BondHelperT
from quantra_common.engine_client._generated.quantra.CdsHelperConventions import (
    CdsHelperConventionsT,
)
from quantra_common.engine_client._generated.quantra.CdsQuote import CdsQuoteT
from quantra_common.engine_client._generated.quantra.CreditCurveSpec import (
    CreditCurveSpecT,
)
from quantra_common.engine_client._generated.quantra.CreditMarketData import (
    CreditMarketDataT,
)
from quantra_common.engine_client._generated.quantra.CrossCcyBasisHelper import (
    CrossCcyBasisHelperT,
)
from quantra_common.engine_client._generated.quantra.CurveRef import CurveRefT
from quantra_common.engine_client._generated.quantra.DatedOISHelper import (
    DatedOISHelperT,
)
from quantra_common.engine_client._generated.quantra.DepositHelper import DepositHelperT
from quantra_common.engine_client._generated.quantra.DiscountFactorPoint import (
    DiscountFactorPointT,
)
from quantra_common.engine_client._generated.quantra.enums.BootstrapTrait import (
    BootstrapTrait,
)
from quantra_common.engine_client._generated.quantra.enums.BusinessDayConvention import (
    BusinessDayConvention,
)
from quantra_common.engine_client._generated.quantra.enums.Calendar import Calendar
from quantra_common.engine_client._generated.quantra.enums.CdsHelperModel import (
    CdsHelperModel,
)
from quantra_common.engine_client._generated.quantra.enums.CdsQuoteType import (
    CdsQuoteType,
)
from quantra_common.engine_client._generated.quantra.enums.Compounding import (
    Compounding,
)
from quantra_common.engine_client._generated.quantra.enums.CPIInterpolationType import (
    CPIInterpolationType,
)
from quantra_common.engine_client._generated.quantra.enums.DateGenerationRule import (
    DateGenerationRule,
)
from quantra_common.engine_client._generated.quantra.enums.DayCounter import DayCounter
from quantra_common.engine_client._generated.quantra.enums.Frequency import Frequency
from quantra_common.engine_client._generated.quantra.enums.InflationCurveKind import (
    InflationCurveKind,
)
from quantra_common.engine_client._generated.quantra.enums.Interpolator import (
    Interpolator,
)
from quantra_common.engine_client._generated.quantra.enums.IrModelType import (
    IrModelType,
)
from quantra_common.engine_client._generated.quantra.enums.ModelParamMode import (
    ModelParamMode,
)
from quantra_common.engine_client._generated.quantra.enums.RateAveragingType import (
    RateAveragingType,
)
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
from quantra_common.engine_client._generated.quantra.EquityMarketData import (
    EquityMarketDataT,
)
from quantra_common.engine_client._generated.quantra.EquityUnderlyingSpec import (
    EquityUnderlyingSpecT,
)
from quantra_common.engine_client._generated.quantra.Fixing import FixingT
from quantra_common.engine_client._generated.quantra.ForwardRatePoint import (
    ForwardRatePointT,
)
from quantra_common.engine_client._generated.quantra.FRAHelper import FRAHelperT
from quantra_common.engine_client._generated.quantra.FutureHelper import FutureHelperT
from quantra_common.engine_client._generated.quantra.FxMarketData import FxMarketDataT
from quantra_common.engine_client._generated.quantra.FxSpotSpec import FxSpotSpecT
from quantra_common.engine_client._generated.quantra.FxSwapHelper import FxSwapHelperT
from quantra_common.engine_client._generated.quantra.HelperDependencies import (
    HelperDependenciesT,
)
from quantra_common.engine_client._generated.quantra.IndexDef import IndexDefT
from quantra_common.engine_client._generated.quantra.IndexRef import IndexRefT
from quantra_common.engine_client._generated.quantra.IndexType import IndexType
from quantra_common.engine_client._generated.quantra.InflationCurveSpec import (
    InflationCurveSpecT,
)
from quantra_common.engine_client._generated.quantra.InflationIndexSpec import (
    InflationIndexSpecT,
)
from quantra_common.engine_client._generated.quantra.InflationMarketData import (
    InflationMarketDataT,
)
from quantra_common.engine_client._generated.quantra.InflationPoint import (
    InflationPoint,
)
from quantra_common.engine_client._generated.quantra.InflationPointWrapper import (
    InflationPointWrapperT,
)
from quantra_common.engine_client._generated.quantra.IrVolBaseSpec import IrVolBaseSpecT
from quantra_common.engine_client._generated.quantra.ModelPayload import ModelPayload
from quantra_common.engine_client._generated.quantra.ModelSpec import ModelSpecT
from quantra_common.engine_client._generated.quantra.OISHelper import OISHelperT
from quantra_common.engine_client._generated.quantra.Period import PeriodT
from quantra_common.engine_client._generated.quantra.Point import Point
from quantra_common.engine_client._generated.quantra.PointsWrapper import PointsWrapperT
from quantra_common.engine_client._generated.quantra.Pricing import PricingT
from quantra_common.engine_client._generated.quantra.PricingOptions import (
    PricingOptionsT,
)
from quantra_common.engine_client._generated.quantra.QuoteKind import QuoteKind
from quantra_common.engine_client._generated.quantra.QuoteMatrix2D import (
    QuoteMatrix2DT,
)
from quantra_common.engine_client._generated.quantra.QuoteSpec import QuoteSpecT
from quantra_common.engine_client._generated.quantra.QuoteTensor3D import (
    QuoteTensor3DT,
)
from quantra_common.engine_client._generated.quantra.QuoteType import QuoteType
from quantra_common.engine_client._generated.quantra.RatesMarketData import (
    RatesMarketDataT,
)
from quantra_common.engine_client._generated.quantra.Schedule import ScheduleT
from quantra_common.engine_client._generated.quantra.SwapHelper import SwapHelperT
from quantra_common.engine_client._generated.quantra.SwapIndexDef import SwapIndexDefT
from quantra_common.engine_client._generated.quantra.SwapIndexFixedLegSpec import (
    SwapIndexFixedLegSpecT,
)
from quantra_common.engine_client._generated.quantra.SwapIndexFloatLegSpec import (
    SwapIndexFloatLegSpecT,
)
from quantra_common.engine_client._generated.quantra.SwapIndexKind import SwapIndexKind
from quantra_common.engine_client._generated.quantra.SwaptionModelSpec import (
    SwaptionModelSpecT,
)
from quantra_common.engine_client._generated.quantra.SwaptionSabrCalibrateSpec import (
    SwaptionSabrCalibrateSpecT,
)
from quantra_common.engine_client._generated.quantra.SwaptionSabrParamsSpec import (
    SwaptionSabrParamsSpecT,
)
from quantra_common.engine_client._generated.quantra.SwaptionVolAtmMatrixSpec import (
    SwaptionVolAtmMatrixSpecT,
)
from quantra_common.engine_client._generated.quantra.SwaptionVolConstantSpec import (
    SwaptionVolConstantSpecT,
)
from quantra_common.engine_client._generated.quantra.SwaptionVolPayload import (
    SwaptionVolPayload,
)
from quantra_common.engine_client._generated.quantra.SwaptionVolSmileCubeSpec import (
    SwaptionVolSmileCubeSpecT,
)
from quantra_common.engine_client._generated.quantra.SwaptionVolSpec import (
    SwaptionVolSpecT,
)
from quantra_common.engine_client._generated.quantra.TermStructure import (
    TermStructureT,
)
from quantra_common.engine_client._generated.quantra.VolatilityMarketData import (
    VolatilityMarketDataT,
)
from quantra_common.engine_client._generated.quantra.VolPayload import VolPayload
from quantra_common.engine_client._generated.quantra.VolSurfaceSpec import (
    VolSurfaceSpecT,
)
from quantra_common.engine_client._generated.quantra.YearOnYearInflationSwapHelper import (
    YearOnYearInflationSwapHelperT,
)
from quantra_common.engine_client._generated.quantra.ZeroCouponInflationSwapHelper import (
    ZeroCouponInflationSwapHelperT,
)
from quantra_common.engine_client._generated.quantra.ZeroRatePoint import ZeroRatePointT
from quantra_orchestrator.pricing._fb_helpers import (
    DEFAULT_CDS_MODEL_ID,
    DEFAULT_EQUITY_MODEL_ID,
    build_canonical_cds_model,
    build_canonical_coupon_pricer,
    build_canonical_equity_model,
    make_period,
)
from quantra_orchestrator.pricing._readers import (
    DetailedErrorFactory,
    PeriodError,
    bool_value,
    enum_value,
    float_value,
    int_value,
    invalid,
    missing,
    parse_period,
    period_from_fields,
    reading,
)
from quantra_orchestrator.pricing.fixings import is_unresolved
from quantra_orchestrator.pricing.vol_cell_quotes import (
    scan_vol_surface_cells,
    substitute_vol_surface_cells,
)

# ---------------------------------------------------------------------------
# Structural typing — the resolved shapes the translator reads
# ---------------------------------------------------------------------------
# The translator is shared across the six Phase-3 products, each of which
# defines its own ``ResolvedCurve`` / ``ResolvedQuoteValue`` Pydantic models.
# Rather than import any one product's models (which would couple the shared
# translator to swap_ir), we type against read-only Protocols. Pydantic model
# instances satisfy them structurally.


class CurveRole(StrEnum):
    """The role a resolved curve plays in a per-trade reference.

    The assemblers tag each resolved curve with its role rather than handing
    the route a flat positional list; :class:`ResolvedMarketData` carries the
    ``role → resolved-curve-id`` map and each ``_build_one_<product>`` reads the
    reference slot it needs by role.

    A ``str`` enum so a role doubles as a stable dict key and reads naturally in
    structured logs / 422 details.
    """

    DISCOUNT = "discount"
    FORWARDING = "forwarding"
    PROJECTION = "projection"
    NOMINAL = "nominal"
    INFLATION = "inflation"
    DIVIDEND = "dividend"


class ResolvedCurveLike(Protocol):
    """The read surface :func:`translate_curve` needs off a product ``ResolvedCurve``."""

    @property
    def id(self) -> UUID | None: ...

    @property
    def name(self) -> str: ...

    @property
    def day_counter(self) -> str | None: ...

    @property
    def reference_date(self) -> date | None: ...

    @property
    def points(self) -> Sequence[Mapping[str, Any]]: ...

    @property
    def body(self) -> Mapping[str, Any]: ...


class ResolvedQuoteValueLike(Protocol):
    """The read surface the quote-substitution map needs off a ``ResolvedQuoteValue``."""

    @property
    def canonical_id(self) -> str: ...

    @property
    def value(self) -> float: ...


class ResolvedVolSurfaceLike(Protocol):
    """The read surface :func:`translate_vol_surface` needs off a product ``ResolvedVolSurface``.

    Defined for the swaption vertical; the equity surface satisfies the
    same shape structurally — both carry ``kind`` (the ``app.vol_surfaces.kind``
    discriminator) and a loose ``payload`` body.
    """

    @property
    def id(self) -> UUID | None: ...

    @property
    def name(self) -> str: ...

    @property
    def kind(self) -> str: ...

    @property
    def payload(self) -> Mapping[str, Any]: ...


class ResolvedModelLike(Protocol):
    """The read surface :func:`translate_model` needs off a product resolved model.

    Defined for the swaption ``ResolvedSwaptionModel``; the cds / equity model
    shapes satisfy it structurally — ``kind`` is the model
    discriminator and ``payload`` carries the (non-MD-resolved) config knobs.
    """

    @property
    def id(self) -> UUID | None: ...

    @property
    def name(self) -> str: ...

    @property
    def kind(self) -> str: ...

    @property
    def payload(self) -> Mapping[str, Any]: ...


class ResolvedCreditCurveLike(Protocol):
    """The read surface :func:`translate_credit_curve` needs off a ``ResolvedCreditCurve``.

    The credit curve is **not** MD-resolved: its hazard / par-spread
    inputs are inline literals the assembler already validated, never
    ``quote_id``s. The translator reads the body to build a faithful
    :class:`CreditCurveSpec` whose id honours the resolved entity and
    whose hazard inputs are the supplied ``flat_hazard_rate`` (flat path) or
    inline ``par-spread`` / ``upfront`` quotes (engine bootstrap path), never
    the canonical 2 % / 40 % fixture.
    """

    @property
    def id(self) -> UUID | None: ...

    @property
    def name(self) -> str: ...

    @property
    def recovery_rate(self) -> float: ...

    @property
    def body(self) -> Mapping[str, Any]: ...


class ResolvedIndexLike(Protocol):
    """The read surface :func:`translate_index` needs off a product ``ResolvedIndex``.

    The float-leg / projection index a swap_ir float leg and a bonds-floating
    projection reference. The body is **not** MD-resolved (its tenor / calendar
    / fixing-days knobs are pure config); the translator reads it to build
    a faithful :class:`IndexDef` whose id honours the resolved entity.
    """

    @property
    def id(self) -> UUID | None: ...

    @property
    def name(self) -> str: ...

    @property
    def kind(self) -> str: ...

    @property
    def currency(self) -> str | None: ...

    @property
    def calendar(self) -> str | None: ...

    @property
    def day_counter(self) -> str | None: ...

    @property
    def body(self) -> Mapping[str, Any]: ...


class ResolvedSpotQuoteLike(Protocol):
    """The read surface :func:`translate_spot_quote` needs off a ``ResolvedSpotQuote``.

    The equity underlier spot. Two value sources mirror the product's
    ``SpotQuoteRef`` branches: an inline ``value`` short-circuits MD, or a
    ``canonical_id`` that resolves against the MD map (equity options does
    not bypass MD). The translator writes the resolved value into the
    underlier-spot :class:`QuoteSpec` and honours the resolved id; a
    ``canonical_id`` with no resolved value is a 422, never a silent default
    .
    """

    @property
    def canonical_id(self) -> str | None: ...

    @property
    def value(self) -> float | None: ...


class ResolvedInflationIndexLike(Protocol):
    """The read surface :func:`translate_inflation_index` needs off a ``ResolvedInflationIndex``.

    The inflation index is **not** MD-resolved: its body carries the
    historical CPI fixings + engine conventions (calendar / frequency / lags)
    consumed verbatim, never ``quote_id``s. ``index_id`` is the engine-facing
    string id (e.g. ``"EUHICP"``) the swap body's ``inflation_index_id`` and the
    ``InflationCurveSpec.indexId`` both reference; the inflation **curve**
    that bootstraps over it still flows through MD (its helper ``quoteValue``s
    substitute).
    """

    @property
    def id(self) -> UUID | None: ...

    @property
    def name(self) -> str: ...

    @property
    def index_id(self) -> str: ...

    @property
    def currency(self) -> str | None: ...

    @property
    def day_counter(self) -> str | None: ...

    @property
    def body(self) -> Mapping[str, Any]: ...


class ResolvedFxSpotLike(Protocol):
    """The read surface :func:`translate_fx_spot` needs off a product ``ResolvedFxSpot``.

    Mirrors the engine's ``FxSpotSpec`` (``docs/http-api.md`` § "FX spot market
    data"): a pair as two ISO codes, the spot ``rate`` (or the MD ``quote_id``
    the orchestrator resolves server-side), the spot lag, the joint settlement
    calendars and the business-day convention.
    """

    @property
    def id(self) -> UUID | None: ...

    @property
    def name(self) -> str: ...

    @property
    def base_currency(self) -> str: ...

    @property
    def quote_currency(self) -> str: ...

    @property
    def rate(self) -> float | None: ...

    @property
    def quote_id(self) -> str | None: ...

    @property
    def spot_days(self) -> int: ...

    @property
    def settlement_calendars(self) -> Sequence[str]: ...

    @property
    def business_day_convention(self) -> str: ...


@dataclass(frozen=True, slots=True)
class ResolvedMarketData:
    """Everything the translator needs to build one request's ``Pricing`` graph.

    Captured once per request at route scope and passed into the
    widened ``build_<product>_request(..., resolved=...)``. Frozen + slotted so
    it is a cheap, immutable value safe to close over in the route's
    ``price_batch`` lambda.

    Every request populates :attr:`as_of`, :attr:`curves` and :attr:`quotes`.
    The remaining fields are per-product: each product fills the field(s) it
    resolves and the translator branches on what is present, so the container
    is extensible *without widening the seam*.
    """

    as_of: str
    curves: tuple[ResolvedCurveLike, ...]
    quotes: tuple[ResolvedQuoteValueLike, ...]
    # ``role → resolved-curve-id`` map. The translator builds one
    # ``rates.curves[]`` entry per curve in :attr:`curves` (faithful, no drop);
    # each ``_build_one_<product>`` reads the reference slot it needs by role
    # (:meth:`curve_id_for_role`), replacing the older positional convention.
    curve_roles: Mapping[CurveRole, str] = field(default_factory=dict)
    # The trade's float-leg / projection index (required by the products with
    # a floating leg); registered under ``rates.indices``.
    index: ResolvedIndexLike | None = None
    # The resolved vol surfaces + models (swaption / equity).
    vol_surfaces: tuple[ResolvedVolSurfaceLike, ...] = ()
    models: tuple[ResolvedModelLike, ...] = ()
    # Ask the engine for per-period cash flows (swaps). ``False`` keeps the
    # response small for callers that only need the NPV.
    include_flows: bool = True
    # The resolved credit curve (cds). When present its faithful
    # ``CreditCurveSpec`` lands under ``credit.credit_curves`` (flat-hazard or
    # inline par-spread bootstrap) and the per-trade ``creditCurveId`` honours
    # its resolved id, never the canonical 2 % / 40 % fixture.
    credit_curve: ResolvedCreditCurveLike | None = None
    # The resolved inflation index (swaps_inflation). When present its
    # faithful ``InflationIndexSpec`` lands under
    # ``Pricing.inflation.inflationIndices`` (body consumed verbatim) and the
    # per-trade ``inflationIndexId`` + the inflation curve's ``indexId`` honour its
    # resolved ``index_id``, never ``CANONICAL_INFLATION_INDEX_ID``. Index
    # presence is the inflation-bundle discriminator.
    inflation_index: ResolvedInflationIndexLike | None = None
    # The resolved inflation curve (rates-shaped, ZCIIS/YYIIS helper points).
    # Translated into ``InflationCurveSpec`` under
    # ``Pricing.inflation.inflationCurves`` with quote substitution; kept
    # **separate** from :attr:`curves` (which feed ``rates.curves``) because its
    # helper points are inflation-swap helpers, not rates helpers. The ZCIIS-vs-
    # YYIIS helper kind is chosen by the ``swap_kind`` discriminator the engine_io
    # reads off ``shared_inputs`` and passes to
    # :func:`build_pricing_from_resolved`, never carried in this container.
    inflation_curve: ResolvedCurveLike | None = None
    # The resolved equity underlier spot (equity_options). When present the
    # translator emits the underlier-spot ``QuoteSpec`` under ``Pricing.quotes``
    # (faithful value), the default equity model under ``volatility.models``
    # and the ``EquityUnderlyingSpec`` under ``EquityMarketData``; the per-trade
    # spot / underlier ids honour the resolved entity. Spot presence is the
    # equity-bundle discriminator (spot is equity-only today).
    spot: ResolvedSpotQuoteLike | None = None
    # Explicitly resolved indices (engine 0.9.0+ FX products / multi-index
    # curves). Each is registered verbatim under ``rates.indices`` (faithful
    # ``IndexDef`` via :func:`translate_index`) so curve helpers can reference
    # indices that are neither the single instrument ``index`` nor on the
    # known-index catalogs (e.g. an overnight index stored in ``app.indices``
    # under its own conventions). Empty for every pre-FX product → the
    # registry is unchanged (byte-identical wire).
    indices: tuple[ResolvedIndexLike, ...] = ()
    # The resolved FX spots (engine 0.9.0+). When non-empty they are
    # translated into ``Pricing.fx.spots[]`` (``FxSpotSpec``) with the MD
    # ``quote_id`` substituted server-side; the FX-implied curve
    # helpers (``FxSwapHelper`` / ``CrossCcyBasisHelper``) and the FX forward
    # reference them by id. Empty → ``Pricing.fx`` is left ABSENT so every
    # existing product's wire is byte-identical.
    fx_spots: tuple[ResolvedFxSpotLike, ...] = ()

    def curve_id_for_role(self, role: CurveRole) -> str | None:
        """Return the resolved engine-facing curve id assigned to ``role``.

        ``None`` when the assembler did not tag that role (the caller decides
        the fallback — e.g. swap_ir reuses the discount curve for forwarding).
        """

        return self.curve_roles.get(role)

    @property
    def forwarding_index_id(self) -> str:
        """The id the float-leg / projection index ref points at.

        The resolved index's id when one was supplied, else the interim default
        forwarding-index id (the documented placeholder for the not-yet-resolved
        case; see :data:`DEFAULT_FORWARDING_INDEX_ID`).
        """

        if self.index is None:
            raise IndexTranslationError(
                "This trade has a floating leg but no float index was resolved.",
                details=[{"missing_field": "index", "reason": "float index required"}],
            )
        return resolved_index_id(self.index)


# ---------------------------------------------------------------------------
# Neutral translation errors
# ---------------------------------------------------------------------------
# The translator is product-agnostic, so it raises *neutral* exceptions and
# lets each product's ``engine_io.py`` map them onto that product's existing
# 422 codes (``<product>_curve_resolution_failed`` /
# ``<product>_quote_resolution_failed``). This keeps the catalog unchanged
# (no new codes) while the shared translator stays free of FastAPI / product
# imports.


class TranslationError(Exception):
    """Base for every faithful-translation failure (always maps to a 422)."""


class CurveTranslationError(TranslationError):
    """A resolved curve cannot be translated into a bootstrappable FB graph.

    Maps to the product's ``<product>_curve_resolution_failed`` (422). The
    optional ``details`` mirror the structured-context shape the product 422s
    already carry.
    """

    def __init__(self, reason: str, *, details: list[dict[str, Any]] | None = None) -> None:
        super().__init__(reason)
        self.reason = reason
        self.details = details


class UnknownHelperKindError(CurveTranslationError):
    """A curve point's ``point_type`` is missing or not on the translator's map.

    A :class:`CurveTranslationError` subclass (so callers that only catch the
    base still map it to ``*_curve_resolution_failed``) — but distinct so a
    caller / test can recognise the "unknown kind, escalate" case.
    """

    def __init__(self, kind: object) -> None:
        super().__init__(
            f"Unknown curve helper kind {kind!r}; the translator maps only "
            f"{', '.join(sorted(_HELPER_SPECS))}; there is no default for "
            "an unknown kind.",
            details=[{"helper_kind": kind}],
        )
        self.kind = kind


class FxSpotTranslationError(TranslationError):
    """A resolved FX spot cannot be translated into a valid ``FxSpotSpec``.

    Mirrors the engine's own rejection list (``docs/http-api.md`` § "FX spot
    market data" / "Rejected requests") pre-flight so the caller gets a typed
    422 naming the field instead of an engine 400: a currency that is not three
    uppercase letters, ``base_currency == quote_currency``, both or neither of
    ``rate`` / ``quote_id``, a non-positive rate, a negative ``spot_days``, an
    empty / unknown ``settlement_calendars`` entry, an unknown
    ``business_day_convention``.
    """

    def __init__(self, reason: str, *, details: list[dict[str, Any]] | None = None) -> None:
        super().__init__(reason)
        self.reason = reason
        self.details = details


class IndexRegistrationError(CurveTranslationError):
    """A curve helper references an index id with no registrable ``IndexDef``.

    The engine's ``IndexRegistry`` is keyed by ``IndexDef.id`` and resolves every
    helper ref (``OISHelper.overnightIndex`` / ``SwapHelper.floatIndex``). When a
    helper references an id that is neither the trade's index, an index supplied
    with the request, nor a built-in standard index
    (:data:`_KNOWN_OVERNIGHT_INDICES`, :data:`_KNOWN_IBOR_INDICES`), the
    orchestrator cannot emit a
    faithful ``IndexDef`` for it — and sending a *bogus* placeholder would mis-
    price silently (the failure mode). So it raises this actionable 422
    instead of letting the request reach the engine and fail with an opaque
    ``NOT_FOUND: Unknown index id: <id>`` (the error-quality defect this
    closes). A :class:`CurveTranslationError` subclass so a base-only catch maps
    it to the product's ``<product>_curve_resolution_failed`` 422 (no new error
    code needed; the ``details`` name the unregistered id + the known catalog).
    """

    def __init__(self, index_id: str, known_index_ids: Sequence[str]) -> None:
        known = list(known_index_ids)
        super().__init__(
            f"Curve helper references index id {index_id!r}, which is neither the "
            "trade's index, an index supplied with the request (pricing.indices), "
            f"nor a built-in standard index ({', '.join(known) or 'none'}). Pass "
            "its definition in pricing.indices; the engine cannot bootstrap a "
            "curve against an unregistered index.",
            details=[{"unregistered_index_id": index_id, "known_index_ids": known}],
        )
        self.index_id = index_id


class IndexTranslationError(IndexRegistrationError):
    """A rate index (resolved entity, inline body or helper reference) is unusable.

    Raised for a missing or invalid convention field of an index, and for a
    curve helper that names no index at all. A :class:`CurveTranslationError`
    (through :class:`IndexRegistrationError`), so every product maps it to its
    ``*_curve_resolution_failed`` 422 and the curve preview to its 422; the
    ``details`` name the index, the field and the value.
    """

    def __init__(self, reason: str, *, details: list[dict[str, Any]] | None = None) -> None:
        CurveTranslationError.__init__(self, reason, details=details)
        first = (details or [{}])[0]
        self.index_id = str(first.get("index") or "")


class ModelTranslationError(TranslationError):
    """A resolved pricing model cannot be translated (unknown kind, missing parameters)."""

    def __init__(self, reason: str, *, details: list[dict[str, Any]] | None = None) -> None:
        super().__init__(reason)
        self.reason = reason
        self.details = details


class QuoteResolutionError(TranslationError):
    """One or more ``quote_id``s on the curves had no resolved MD value.

    Maps to the product's ``<product>_quote_resolution_failed`` (422). Collects
    every missing canonical id so the client patches them in one pass (mirrors
    ``md_resolution``'s batch semantics).
    """

    def __init__(self, missing_canonical_ids: Sequence[str]) -> None:
        self.missing_canonical_ids = list(missing_canonical_ids)
        super().__init__(
            f"{len(self.missing_canonical_ids)} quote id(s) could not be "
            "substituted into the curve / surface points."
        )


class VolSurfaceTranslationError(TranslationError):
    """A resolved vol surface cannot be translated into a bootstrappable FB spec.

    Maps to the product's ``<product>_surface_resolution_failed`` (422) — the
    surface-side analogue of :class:`CurveTranslationError`, kept distinct so a
    caller / test can branch on which resolved input failed. The optional
    ``details`` mirror the structured-context shape the product 422s carry.
    """

    def __init__(self, reason: str, *, details: list[dict[str, Any]] | None = None) -> None:
        super().__init__(reason)
        self.reason = reason
        self.details = details


class UnknownVolSurfaceKindError(VolSurfaceTranslationError):
    """A vol surface's ``kind`` is not one the translator maps.

    A :class:`VolSurfaceTranslationError` subclass (so a base-only catch still
    maps it to ``*_surface_resolution_failed``) — but distinct so a caller /
    test can recognise the "unknown kind, escalate" case. No
    canonical fallback: an unmapped surface kind is refused.
    """

    def __init__(self, kind: object) -> None:
        super().__init__(
            f"Unknown vol-surface kind {kind!r}; the translator maps only "
            f"{', '.join(sorted(_VOL_SURFACE_KINDS))}; there is no default for "
            "an unknown kind.",
            details=[{"vol_surface_kind": kind}],
        )
        self.kind = kind


class SpotTranslationError(TranslationError):
    """A resolved equity spot cannot be translated into an underlier ``QuoteSpec``.

    Maps to the product's ``equity_option_spot_resolution_failed`` (422) — the
    spot-side analogue of :class:`CurveTranslationError`, kept distinct so a
    caller / test can branch on which resolved input failed. Fires when the
    resolved spot carries neither an inline ``value`` nor a ``canonical_id``
    (the product's ``SpotQuoteRef`` validator already rejects that upstream —
    this is the belt-and-braces translator copy). An unresolved ``canonical_id``
    is a :class:`QuoteResolutionError`, not this. The optional ``details`` mirror
    the structured-context shape the equity 422s carry.
    """

    def __init__(self, reason: str, *, details: list[dict[str, Any]] | None = None) -> None:
        super().__init__(reason)
        self.reason = reason
        self.details = details


class CreditCurveTranslationError(TranslationError):
    """A resolved credit curve cannot be translated into a bootstrappable FB spec.

    Maps to the product's ``cds_credit_curve_resolution_failed`` (422) — the
    credit-side analogue of :class:`CurveTranslationError`, kept distinct so a
    caller / test can branch on which resolved input failed. Credit curves
    bypass MD, so this never wraps a quote-resolution miss; it fires when
    the body carries neither a usable ``flat_hazard_rate`` nor inline
    par-spread / upfront quotes (the assembler already rejects those upstream —
    this is the belt-and-braces translator copy). The optional ``details``
    mirror the structured-context shape the cds 422s carry.
    """

    def __init__(self, reason: str, *, details: list[dict[str, Any]] | None = None) -> None:
        super().__init__(reason)
        self.reason = reason
        self.details = details


class CreditCurveInvariantError(CreditCurveTranslationError):
    """A credit curve pairs a non-zero ``flat_hazard_rate`` with inline quotes.

    The HARD invariant: the engine's ``PriceCDS`` bootstraps a
    non-flat curve from the inline par-spread / upfront quotes **only** when
    ``flat_hazard_rate == 0``; a non-zero ``flat_hazard_rate`` silently
    overrides the quotes and the engine prices a flat curve instead. Emitting
    both would therefore discard the caller's term structure with no error —
    exactly the silent-fixture failure mode this module exists to kill. The
    translator
    never produces this pairing (the bootstrap branch pins
    ``flat_hazard_rate = 0``); this guard is the belt-and-braces assertion that
    a future refactor can't reintroduce it. A
    :class:`CreditCurveTranslationError` subclass so a base-only catch still
    maps it to ``cds_credit_curve_resolution_failed``.
    """

    def __init__(self, flat_hazard_rate: float, quote_count: int) -> None:
        super().__init__(
            f"Credit curve supplies {quote_count} inline quote(s) with a "
            f"non-zero flat_hazard_rate={flat_hazard_rate!r}; the engine would "
            "silently discard the quotes and bootstrap a flat curve. "
            "An inline-quote credit curve MUST emit flat_hazard_rate=0 "
            "so the engine bootstraps the supplied term structure.",
            details=[{"flat_hazard_rate": flat_hazard_rate, "quote_count": quote_count}],
        )
        self.flat_hazard_rate = flat_hazard_rate
        self.quote_count = quote_count


class InflationIndexTranslationError(TranslationError):
    """A resolved inflation index cannot be translated into an ``InflationIndexSpec``.

    Maps to the product's ``swap_inflation_index_resolution_failed`` (422) — the
    index-side analogue of :class:`CurveTranslationError`, kept distinct so a
    caller / test can branch on which resolved input failed. The inflation index
    bypasses MD, so this never wraps a quote-resolution miss; it fires when
    the index body carries a malformed ``fixings`` block (not a list, or an entry
    missing a ``date`` / numeric ``value``). The optional ``details`` mirror the
    structured-context shape the swaps_inflation 422s carry. No canonical fallback
    : a malformed index is refused, not silently defaulted.
    """

    def __init__(self, reason: str, *, details: list[dict[str, Any]] | None = None) -> None:
        super().__init__(reason)
        self.reason = reason
        self.details = details


class AsOfMismatchError(
    CurveTranslationError,
    VolSurfaceTranslationError,
    CreditCurveTranslationError,
    InflationIndexTranslationError,
):
    """A dated market object does not match the pricing ``as_of``.

    The rule (one for every product): an object built from tenor-relative
    inputs (rate-helper curves, tenor value curves, constant vols, tenor credit
    and inflation quotes, swaption vol matrices) is anchored at ``as_of``; an
    object whose content carries explicit dates (value-curve pillar dates,
    calibrated equity vol slices) is only valid on its own reference date, so a
    different ``as_of`` is this 422, naming the entity and both dates. It
    subclasses every translation family so any existing handler maps it to a
    422; the pricing routes map it to ``pricing_as_of_mismatch``.
    """

    def __init__(self, *, entity: str, kind: str, reference_date: str, as_of: str) -> None:
        reason = (
            f"{kind} {entity!r} is dated {reference_date} and its content is dated "
            f"(explicit pillar or expiry dates), so it can only price at as_of = "
            f"{reference_date}; the request has as_of = {as_of}. Price at the "
            "object's date or rebuild it for the new date."
        )
        CurveTranslationError.__init__(
            self,
            reason,
            details=[
                {
                    "entity": entity,
                    "kind": kind,
                    "reference_date": reference_date,
                    "as_of": as_of,
                    "rule": "pricing_as_of_mismatch",
                }
            ],
        )
        self.entity = entity
        self.reference_date = reference_date
        self.as_of = as_of


# ---------------------------------------------------------------------------
# Rate indices
# ---------------------------------------------------------------------------
# A swap's floating leg, a swaption underlying and a floating bond reference an
# ``IndexDef`` in ``Pricing.rates.indices``; curve helpers reference indices by
# id too. Every registered index is either the trade's own (request, saved
# trade, or derived from the forwarding curve), an explicitly supplied one, or
# a built-in standard index a helper names. There is no placeholder index:
# see :func:`build_index_registry` and :func:`translate_index` for the rules.

DEFAULT_FORWARDING_INDEX_ID: Final[str] = "forwarding_index"
"""Id the document importer still accepts on curve helpers written for older
versions (a Euribor 6M placeholder). Pricing registers no index under it."""

_INDEX_TYPE_KINDS: Final[dict[str, int]] = {
    "IborIndex": IndexType.Ibor,
    "Ibor": IndexType.Ibor,
    "OvernightIndex": IndexType.Overnight,
    "Overnight": IndexType.Overnight,
}

_INDEX_NAME_KEYS: Final[tuple[str, ...]] = ("name", "family_name", "index_name")


@dataclass(frozen=True, slots=True)
class _KnownOvernightIndex:
    """One catalog entry: the conventions a known overnight index registers with.

    Keyed by the engine-facing id string a curve helper references (e.g.
    ``"ESTR"``). The conventions mirror the engine's contract fixture
    (``tests/contract/ql_reference.py``) so the orchestrator-built ``IndexDef``
    matches what the engine expects when it constructs the QuantLib
    ``OvernightIndex`` dynamically from ``rates.indices``.
    """

    name: str
    calendar: int
    day_counter: int
    currency: str
    fixing_days: int = 0


# known overnight indices a curve helper may reference by id
# (``OISHelper.overnightIndex`` / ``DatedOISHelper.overnightIndex``). When a
# helper references one of these and no resolved/explicit IndexDef already
# carries that id, the translator registers a faithful IndexDef from this
# catalog so the engine can resolve it (instead of failing with an opaque
# ``NOT_FOUND: Unknown index id: ESTR``). ESTR conventions match the engine's
# ``EUR_ESTR`` contract fixture; SOFR / SONIA follow the same standard pattern.
_KNOWN_OVERNIGHT_INDICES: Final[dict[str, _KnownOvernightIndex]] = {
    "ESTR": _KnownOvernightIndex(
        name="ESTR",
        calendar=Calendar.TARGET,
        day_counter=DayCounter.Actual360,
        currency="EUR",
        fixing_days=0,
    ),
    "SOFR": _KnownOvernightIndex(
        name="SOFR",
        calendar=Calendar.UnitedStatesGovernmentBond,  # SOFR fixing calendar
        day_counter=DayCounter.Actual360,
        currency="USD",
        fixing_days=0,
    ),
    "SONIA": _KnownOvernightIndex(
        name="SONIA",
        calendar=Calendar.UnitedKingdom,
        day_counter=DayCounter.Actual365Fixed,
        currency="GBP",
        fixing_days=0,
    ),
}


@dataclass(frozen=True, slots=True)
class _KnownIborIndex:
    """One catalog entry: the conventions a known IBOR forwarding index registers with.

    Keyed by the engine-facing id string a ``SwapHelper.floatIndex`` references
    (e.g. ``"EURIBOR_6M"``). Mirrors :class:`_KnownOvernightIndex` but for a
    term IBOR-style projection index, so it carries the extra fields an
    :class:`IndexType.Ibor` ``IndexDef`` needs that an overnight index does not:
    an explicit ``tenor`` (an overnight index is always 1D) and a
    ``business_day_convention``. The EURIBOR conventions are the market
    standard (TARGET, Actual/360, two fixing days, modified following); the
    USD/GBP LIBOR conventions are QuantLib's standard money-market family
    conventions.
    """

    name: str
    tenor_number: int
    tenor_unit: int
    calendar: int
    day_counter: int
    currency: str
    business_day_convention: int = BusinessDayConvention.ModifiedFollowing
    fixing_days: int = 2


# known IBOR *forwarding* indices a curve helper may reference by id
# (``SwapHelper.floatIndex``). Symmetric to :data:`_KNOWN_OVERNIGHT_INDICES` but
# for term IBOR projection indices: before this a EUR (or USD/GBP) discount /
# projection curve whose ``SwapHelper`` points carried ``float_index:{id:
# "EURIBOR_6M"}`` failed translation with :class:`IndexRegistrationError`
# ("no IndexDef could be registered … nor a known overnight index"), because the
# id is neither the resolved instrument index, the default forwarding index, nor
# an overnight index — so swaption / vol-surface / curve-preview flows that bind a
# EUR curve aborted before ever reaching the engine. The EURIBOR conventions are
# byte-identical to the demo ``app.indices`` rows + the default forwarding index
# (TARGET, Actual360, ModifiedFollowing, 2 fixing days, EUR); the USD/GBP LIBOR
# conventions are QuantLib's standard family conventions.
_KNOWN_IBOR_INDICES: Final[dict[str, _KnownIborIndex]] = {
    "EURIBOR_1M": _KnownIborIndex(
        name="Euribor",
        tenor_number=1,
        tenor_unit=TimeUnit.Months,
        calendar=Calendar.TARGET,
        day_counter=DayCounter.Actual360,
        currency="EUR",
    ),
    "EURIBOR_3M": _KnownIborIndex(
        name="Euribor",
        tenor_number=3,
        tenor_unit=TimeUnit.Months,
        calendar=Calendar.TARGET,
        day_counter=DayCounter.Actual360,
        currency="EUR",
    ),
    "EURIBOR_6M": _KnownIborIndex(
        name="Euribor",
        tenor_number=6,
        tenor_unit=TimeUnit.Months,
        calendar=Calendar.TARGET,
        day_counter=DayCounter.Actual360,
        currency="EUR",
    ),
    "EURIBOR_12M": _KnownIborIndex(
        name="Euribor",
        tenor_number=12,
        tenor_unit=TimeUnit.Months,
        calendar=Calendar.TARGET,
        day_counter=DayCounter.Actual360,
        currency="EUR",
    ),
    "USD_LIBOR_3M": _KnownIborIndex(
        name="USDLibor",
        tenor_number=3,
        tenor_unit=TimeUnit.Months,
        calendar=Calendar.UnitedStates,
        day_counter=DayCounter.Actual360,
        currency="USD",
    ),
    "USD_LIBOR_6M": _KnownIborIndex(
        name="USDLibor",
        tenor_number=6,
        tenor_unit=TimeUnit.Months,
        calendar=Calendar.UnitedStates,
        day_counter=DayCounter.Actual360,
        currency="USD",
    ),
    "GBP_LIBOR_3M": _KnownIborIndex(
        name="GBPLibor",
        tenor_number=3,
        tenor_unit=TimeUnit.Months,
        calendar=Calendar.UnitedKingdom,
        day_counter=DayCounter.Actual365Fixed,
        currency="GBP",
        fixing_days=0,
    ),
    "GBP_LIBOR_6M": _KnownIborIndex(
        name="GBPLibor",
        tenor_number=6,
        tenor_unit=TimeUnit.Months,
        calendar=Calendar.UnitedKingdom,
        day_counter=DayCounter.Actual365Fixed,
        currency="GBP",
        fixing_days=0,
    ),
}

# The helper kinds that carry an index ref + the body field each reads (mirrors
# the per-kind builders: ``_build_swap`` reads ``float_index``; ``_build_ois`` /
# ``_build_dated_ois`` read ``overnight_index``). Used to collect every index id
# the curve helpers reference so each is registered in ``rates.indices``.
_HELPER_INDEX_REF_FIELDS: Final[dict[str, tuple[str, ...]]] = {
    "SwapHelper": ("float_index",),
    "OISHelper": ("overnight_index",),
    "DatedOISHelper": ("overnight_index",),
    # Engine 0.9.0 cross-currency basis pillar: two floating legs, two indices.
    "CrossCcyBasisHelper": ("base_index", "quote_index"),
}


def _build_known_overnight_index(index_id: str, known: _KnownOvernightIndex) -> IndexDefT:
    """Build a faithful overnight ``IndexDef`` from a catalog entry.

    Reuses the same ``IndexDefT`` assembly the resolved-index / default-index
    paths use (rather than hand-rolling a second encoder), under the *same id
    string the helper references* so the engine's id-keyed registry resolves it.
    """

    idx = IndexDefT()
    idx.id = index_id
    idx.name = known.name
    idx.indexType = IndexType.Overnight
    idx.tenor = make_period(1, TimeUnit.Days)
    idx.fixingDays = known.fixing_days
    idx.calendar = known.calendar
    idx.businessDayConvention = BusinessDayConvention.ModifiedFollowing
    idx.dayCounter = known.day_counter
    idx.endOfMonth = False
    idx.currency = known.currency
    return idx


def _build_known_ibor_index(index_id: str, known: _KnownIborIndex) -> IndexDefT:
    """Build a faithful term-IBOR ``IndexDef`` from a catalog entry.

    Symmetric to :func:`_build_known_overnight_index` but emits an
    :data:`IndexType.Ibor` def with the catalog's explicit tenor + business-day
    convention, under the *same id string the helper references* so the engine's
    id-keyed registry resolves it. The engine's ``build_ibor_index`` constructs a
    generic ``ql.IborIndex`` from exactly these fields (name, tenor, fixingDays,
    currency, calendar, bdc, eom, dayCounter).
    """

    idx = IndexDefT()
    idx.id = index_id
    idx.name = known.name
    idx.indexType = IndexType.Ibor
    idx.tenor = make_period(known.tenor_number, known.tenor_unit)
    idx.fixingDays = known.fixing_days
    idx.calendar = known.calendar
    idx.businessDayConvention = known.business_day_convention
    idx.dayCounter = known.day_counter
    idx.endOfMonth = False
    idx.currency = known.currency
    return idx


def _collect_helper_index_ids(
    curves: Sequence[ResolvedCurveLike],
) -> list[str]:
    """Collect every index id the curves' helper points reference.

    Walks all curves' points, and for each helper kind that carries an index ref
    (:data:`_HELPER_INDEX_REF_FIELDS`) derives the id via the same rule the
    builder uses (:func:`_index_ref_id`). Returns a sorted, de-duplicated list so
    the registry build is deterministic (byte-stable packed ``Pricing``).
    """

    ids: set[str] = set()
    for curve in curves:
        for raw in curve.points:
            if not isinstance(raw, Mapping):
                continue
            kind, inner = _split_point(raw)
            if not isinstance(kind, str):
                continue
            fields = _HELPER_INDEX_REF_FIELDS.get(kind)
            if fields is None:
                continue
            for field_name in fields:
                ids.add(_index_ref_id(inner.get(field_name), field_name))
    return sorted(ids)


def build_index_registry(
    curves: Sequence[ResolvedCurveLike],
    *,
    trade_index: ResolvedIndexLike | None = None,
    explicit: Sequence[ResolvedIndexLike] = (),
) -> list[IndexDefT]:
    """Build the ``rates.indices`` registry for a request.

    The engine's index registry is keyed by ``IndexDef.id`` and resolves both
    the per-trade index reference and every curve-helper reference
    (``SwapHelper.float_index``, ``OISHelper.overnight_index``, ...). Order of
    precedence for a helper reference:

    1. the trade's own index or an explicitly supplied one, matched on its
       engine id, its name or the caller's market id (``EURIBOR_6M``), so the
       curve is bootstrapped on the very definition the trade leg uses (an
       edited fixing lag or calendar reaches both);
    2. the built-in catalog of standard indices (ESTR, SOFR, SONIA, Euribor
       1M/3M/6M/12M, ...);
    3. otherwise a 422 naming the unknown id.

    There is no placeholder index: a helper without an index reference is
    rejected when its point is translated.
    """

    indices_by_id: dict[str, IndexDefT] = {}
    by_alias: dict[str, IndexDefT] = {}
    supplied = [*([trade_index] if trade_index is not None else []), *explicit]
    for entity in supplied:
        definition = translate_index(entity)
        indices_by_id[str(definition.id)] = definition
        for alias in index_aliases(entity):
            by_alias.setdefault(alias, definition)
    for index_id in _collect_helper_index_ids(curves):
        if index_id in indices_by_id:
            continue
        aliased = by_alias.get(index_id)
        if aliased is not None:
            copy = translate_index_copy(aliased, index_id)
            indices_by_id[index_id] = copy
            continue
        known_on = _KNOWN_OVERNIGHT_INDICES.get(index_id)
        if known_on is not None:
            indices_by_id[index_id] = _build_known_overnight_index(index_id, known_on)
            continue
        known_ibor = _KNOWN_IBOR_INDICES.get(index_id)
        if known_ibor is not None:
            indices_by_id[index_id] = _build_known_ibor_index(index_id, known_ibor)
            continue
        raise IndexRegistrationError(
            index_id,
            sorted(
                set(indices_by_id)
                | set(by_alias)
                | set(_KNOWN_OVERNIGHT_INDICES)
                | set(_KNOWN_IBOR_INDICES)
            ),
        )
    return list(indices_by_id.values())


def translate_index_copy(definition: IndexDefT, index_id: str) -> IndexDefT:
    """A copy of ``definition`` registered under another id (a helper's alias)."""

    copy = IndexDefT()
    for attr, value in vars(definition).items():
        setattr(copy, attr, value)
    copy.id = index_id
    return copy


def _build_rates_indices(resolved: ResolvedMarketData) -> list[IndexDefT]:
    """The ``rates.indices`` registry of a resolved request (see :func:`build_index_registry`)."""

    return build_index_registry(
        resolved.curves, trade_index=resolved.index, explicit=resolved.indices
    )


def _require_trade_index(resolved: ResolvedMarketData) -> ResolvedIndexLike:
    if resolved.index is None:
        raise IndexTranslationError(
            "This trade has a floating leg but no float index was resolved: supply "
            "the index (by id or inline) on the request or the saved trade.",
            details=[{"missing_field": "index", "reason": "float index required"}],
        )
    return resolved.index


def forwarding_index_currency(resolved: ResolvedMarketData) -> str:
    """ISO currency of the ``IndexDef`` the float leg projects on.

    The engine rejects a floating leg whose currency differs from its index's
    ``IndexDef.currency``; reading it off the same definition the registry
    carries keeps the two in agreement.
    """

    return str(translate_index(_require_trade_index(resolved)).currency)


def forwarding_index_is_overnight(resolved: ResolvedMarketData) -> bool:
    """Whether the float leg's index is an OVERNIGHT index (``OvernightCoupons``)."""

    index = translate_index(_require_trade_index(resolved))
    return bool(index.indexType == IndexType.Overnight)


def _index_body_id(body: Mapping[str, Any]) -> str | None:
    """The caller's own index id carried in the body (``id`` / ``local_id``), if any.

    A UUID string is the database row id, not a market id, so it is skipped.
    """

    for key in ("id", "local_id", "index_id"):
        value = body.get(key)
        if isinstance(value, str) and value:
            try:
                UUID(value)
            except ValueError:
                return value
    return None


def resolved_index_id(index: ResolvedIndexLike) -> str:
    """Derive the stable engine-facing index id from a resolved entity.

    The ``app.indices`` UUID as text when the index came from a row; for an
    inline index the caller's own ``id`` (``"EURIBOR_6M"``) when the body
    carries one, else its name. Curve helpers reference indices by the same
    strings, so an inline id is what keeps the trade leg and the curve helpers
    on one definition.
    """

    if index.id is not None:
        return str(index.id)
    return _index_body_id(index.body or {}) or index.name


def index_aliases(index: ResolvedIndexLike) -> set[str]:
    """Every string a curve helper may use to reference this index.

    The engine id (:func:`resolved_index_id`), the entity name and the caller's
    own market id (``id`` / ``local_id`` in the body).
    """

    body = index.body or {}
    aliases = {resolved_index_id(index), index.name}
    body_id = _index_body_id(body)
    if body_id is not None:
        aliases.add(body_id)
    return {alias for alias in aliases if alias}


_INDEX_KIND_KEYS: Final[tuple[str, ...]] = ("index_type", "indexType", "kind", "type")
_INDEX_KIND_NAMES: Final[dict[str, int]] = {
    "ibor": IndexType.Ibor,
    "iborindex": IndexType.Ibor,
    "overnight": IndexType.Overnight,
    "overnightindex": IndexType.Overnight,
}


def _index_kind(index: ResolvedIndexLike, body: Mapping[str, Any]) -> int:
    """Read the index kind (IBOR or overnight), case-insensitively; anything else → 422.

    The entity column (``kind``), the portal's ``index_type`` / ``type`` keys and
    the inline ``kind`` all name the same thing; every one that is present must
    agree, so ``{"kind": "IBOR", "type": "Overnight"}`` is rejected instead of
    one silently winning.
    """

    found: dict[str, object] = {}
    if index.kind:
        found["kind"] = index.kind
    for key in _INDEX_KIND_KEYS:
        if body.get(key) is not None:
            found[key] = body[key]
    kinds: set[int] = set()
    for key, raw in found.items():
        member = _INDEX_KIND_NAMES.get(raw.strip().lower()) if isinstance(raw, str) else None
        if member is None:
            raise invalid(
                key,
                raw,
                "a rate index is IBOR or overnight",
                allowed=["Ibor", "IborIndex", "Overnight", "OvernightIndex"],
            )
        kinds.add(member)
    if not kinds:
        raise invalid("kind", None, "the index kind is required", allowed=["Ibor", "Overnight"])
    if len(kinds) > 1:
        raise invalid("kind", found, "the kind fields disagree (IBOR and overnight)")
    return kinds.pop()


def _index_tenor(body: Mapping[str, Any], kind: int) -> PeriodT:
    """Read the index tenor. Required for IBOR; an overnight index defaults to 1D."""

    period = period_from_fields(body)
    if period is not None:
        n, unit = period
        if kind == IndexType.Ibor and n <= 0:
            raise invalid("tenor", body.get("tenor"), "an IBOR index needs a positive tenor")
        return make_period(n, unit)
    if kind == IndexType.Overnight:
        return make_period(1, TimeUnit.Days)
    raise invalid("tenor", None, "an IBOR index needs its tenor (e.g. '6M')")


def _body_value(body: Mapping[str, Any], *keys: str) -> object:
    """First non-null value among ``keys`` (snake_case and camelCase spellings)."""

    for key in keys:
        value = body.get(key)
        if value is not None:
            return value
    return None


def _index_body(index: ResolvedIndexLike) -> Mapping[str, Any]:
    """The index body, with a nested portal ``body`` merged over the outer keys."""

    body = dict(index.body or {})
    nested = body.get("body")
    if isinstance(nested, Mapping):
        body = {**{k: v for k, v in body.items() if k != "body"}, **nested}
    return body


def _is_iso_date(value: object) -> bool:
    if not isinstance(value, str):
        return False
    try:
        date.fromisoformat(value)
    except ValueError:
        return False
    return True


# Read fixings lists by identity of the list: one engine request translates its
# index several times (registry, leg, frequency, kind checks) and a resolved
# series holds hundreds of fixings. Bounded; the list itself is kept with its
# result so an id is never reused while cached.
_FIXINGS_CACHE: Final[OrderedDict[int, tuple[list[Any], int, list[FixingT]]]] = OrderedDict()
_FIXINGS_CACHE_SIZE: Final[int] = 128


def _rate_fixings(body: Mapping[str, Any]) -> list[FixingT]:
    """Read ``fixings: [{date, value}]`` (historical index fixings) strictly."""

    raw = body.get("fixings")
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise invalid("fixings", raw, "expected a list of {date, value}")
    cached = _FIXINGS_CACHE.get(id(raw))
    if cached is not None and cached[0] is raw and cached[1] == len(raw):
        _FIXINGS_CACHE.move_to_end(id(raw))
        return list(cached[2])
    out = _read_rate_fixings(raw)
    _FIXINGS_CACHE[id(raw)] = (raw, len(raw), out)
    if len(_FIXINGS_CACHE) > _FIXINGS_CACHE_SIZE:
        _FIXINGS_CACHE.popitem(last=False)
    return list(out)


def _read_rate_fixings(raw: list[Any]) -> list[FixingT]:
    out: list[FixingT] = []
    seen: set[str] = set()
    for i, entry in enumerate(raw):
        fixing_date = entry.get("date") if isinstance(entry, Mapping) else None
        value = entry.get("value") if isinstance(entry, Mapping) else None
        if not _is_iso_date(fixing_date):
            raise invalid(f"fixings[{i}].date", entry, "expected an ISO date (YYYY-MM-DD)")
        assert isinstance(fixing_date, str)  # nosec B101 - checked above
        if isinstance(value, bool) or not isinstance(value, int | float) or not isfinite(value):
            raise invalid(f"fixings[{i}].value", entry, "expected a number (decimal rate)")
        if fixing_date in seen:
            raise invalid(f"fixings[{i}].date", fixing_date, "duplicate fixing date")
        seen.add(fixing_date)
        fixing = FixingT()
        fixing.date = fixing_date
        fixing.value = float(value)
        out.append(fixing)
    return out


def _with_catalog_conventions(
    index: ResolvedIndexLike, body: Mapping[str, Any]
) -> Mapping[str, Any]:
    """Fill the fields a standard index leaves out from its built-in definition.

    An index whose market id is a built-in standard index (``EURIBOR_6M``,
    ``SOFR``, ...) takes that index's published conventions for the fields
    it does not state; stated fields always win. Any other index must state
    its conventions.
    """

    market_id = _index_body_id(body) or index.name
    ibor = _KNOWN_IBOR_INDICES.get(market_id)
    overnight = _KNOWN_OVERNIGHT_INDICES.get(market_id)
    if ibor is None and overnight is None:
        return body
    filled = dict(body)
    if ibor is not None:
        defaults: dict[str, Any] = {
            "fixing_days": ibor.fixing_days,
            "tenor": {"n": ibor.tenor_number, "unit": _time_unit_name(ibor.tenor_unit)},
        }
    else:
        assert overnight is not None  # nosec B101 - one of the two is set
        defaults = {"fixing_days": overnight.fixing_days}
    for key, value in defaults.items():
        camel = "fixingDays" if key == "fixing_days" else key
        if (
            filled.get(key) is None
            and filled.get(camel) is None
            and not (key == "tenor" and filled.get("tenor_number") is not None)
        ):
            filled[key] = value
    return filled


def _time_unit_name(unit: int) -> str:
    return {TimeUnit.Days: "Days", TimeUnit.Weeks: "Weeks", TimeUnit.Months: "Months"}.get(
        unit, "Years"
    )


def translate_index(index: ResolvedIndexLike) -> IndexDefT:
    """Translate one resolved rate index → a faithful ``IndexDef``.

    Required: the kind (IBOR / overnight), currency, calendar and day counter;
    an IBOR index also needs its tenor and fixing days. Documented defaults:
    overnight tenor 1D and fixing days 0; business-day convention
    ModifiedFollowing (IBOR) / Following (overnight); end of month false. Body
    keys are read in snake_case or the portal's camelCase (``fixingDays``,
    ``businessDayConvention``, ``endOfMonth``). Historical ``fixings`` are sent
    to the engine so seasoned trades can price. An index that reads its fixings
    from a market-data series (``fixings_source``) must have been resolved first
    (:func:`quantra_orchestrator.pricing.fixings.resolve_index_fixings`): its
    ``fixings`` then hold the series values merged with the manual ones.
    """

    body = _with_catalog_conventions(index, _index_body(index))
    with reading(IndexTranslationError, f"Index {index.name!r}", index=index.name):
        if is_unresolved(index.body):
            raise invalid(
                "fixings_source",
                body.get("fixings_source"),
                "the index reads its fixings from a market-data series, but they were "
                "not resolved for this request (resolve_index_fixings)",
            )
        idx = IndexDefT()
        idx.id = resolved_index_id(index)
        idx.name = _first_str(body, ("source_name", *_INDEX_NAME_KEYS)) or index.name
        idx.indexType = _index_kind(index, body)
        overnight = idx.indexType == IndexType.Overnight
        idx.tenor = _index_tenor(body, idx.indexType)
        fixing_days = _body_value(body, "fixing_days", "fixingDays")
        if fixing_days is None and not overnight:
            raise invalid("fixing_days", None, "an IBOR index needs its fixing days")
        idx.fixingDays = int_value(fixing_days, 0, "fixing_days", minimum=0)
        calendar = index.calendar or _body_value(body, "calendar")
        if calendar is None:
            raise invalid("calendar", None, "the index calendar is required")
        idx.calendar = _enum(Calendar, calendar, Calendar.TARGET, "calendar")
        idx.businessDayConvention = _enum(
            BusinessDayConvention,
            _body_value(body, "business_day_convention", "businessDayConvention"),
            BusinessDayConvention.Following
            if overnight
            else BusinessDayConvention.ModifiedFollowing,
            "business_day_convention",
        )
        day_counter = index.day_counter or _body_value(body, "day_counter", "dayCounter")
        if day_counter is None:
            raise invalid("day_counter", None, "the index day counter is required")
        idx.dayCounter = _enum(DayCounter, day_counter, DayCounter.Actual360, "day_counter")
        idx.endOfMonth = _bool(
            _body_value(body, "end_of_month", "endOfMonth"), False, "end_of_month"
        )
        currency = index.currency or _first_str(body, ("currency",))
        if currency is None:
            raise invalid("currency", None, "the index currency is required")
        idx.currency = currency
        fixings = _rate_fixings(body)
        if fixings:
            idx.fixings = fixings
    return idx


# ---------------------------------------------------------------------------
# float-leg coupon frequency follows the resolved index tenor
# ---------------------------------------------------------------------------

# The float-leg coupon frequency MUST follow the resolved index tenor (a 3M
# index pays quarterly float coupons, a 6M index semi-annually, …); a hardcoded
# Semiannual made the index tenor invisible to the engine, so on a multi-curve
# (discount ≠ forwarding) setup the 3M-vs-6M choice moved nothing. When no index
# is resolved we keep this documented default so the no-index fallback prices
# exactly as before. This started swap_ir-only and was lifted here so the
# swaption underlying float leg and the floating-rate bond schedule share one
# source of truth and can never disagree with swap_ir's mapping.

# Coupon periods per year → FB ``Frequency`` for the tenors QuantLib can express
# as an integer annual frequency. Keyed by the tenor's length in *months* so a
# ``Years`` tenor normalises through the same table (1Y → 12 → Annual).
_MONTHS_TO_FREQUENCY: Final[dict[int, int]] = {
    1: Frequency.Monthly,
    2: Frequency.Bimonthly,
    3: Frequency.Quarterly,
    4: Frequency.EveryFourthMonth,
    6: Frequency.Semiannual,
    12: Frequency.Annual,
}
_WEEKS_TO_FREQUENCY: Final[dict[int, int]] = {
    1: Frequency.Weekly,
    2: Frequency.Biweekly,
    4: Frequency.EveryFourthWeek,
}


def _frequency_from_period(period: PeriodT) -> int | None:
    """Map a QuantLib-style ``Period`` (n, unit) → the matching coupon ``Frequency``.

    Mirrors ``QuantLib::Period::frequency`` for the tenors that have an exact
    annual frequency: whole-year / whole-month tenors normalise through
    :data:`_MONTHS_TO_FREQUENCY`; weekly / daily tenors map directly. Returns
    ``None`` for a tenor with no clean integer frequency (e.g. 5M, 3W) so the
    caller can fall back to the documented default rather than pick a wrong
    schedule.
    """

    n = int(period.n)
    unit = int(period.unit)
    if n <= 0:
        return None
    if unit == TimeUnit.Years:
        return _MONTHS_TO_FREQUENCY.get(n * 12)
    if unit == TimeUnit.Months:
        return _MONTHS_TO_FREQUENCY.get(n)
    if unit == TimeUnit.Weeks:
        return _WEEKS_TO_FREQUENCY.get(n)
    if unit == TimeUnit.Days:
        return Frequency.Daily if n == 1 else None
    return None


def float_leg_frequency(resolved: ResolvedMarketData) -> int | None:
    """The floating-leg coupon frequency implied by the trade's index.

    An IBOR index pays at its tenor (3M → Quarterly, 6M → Semiannual, 1Y →
    Annual); an overnight index compounds daily and pays Annually (the
    market convention for SOFR / ESTR / SONIA swaps longer than a year). A
    tenor with no exact frequency (5M, 90D) returns ``None``: the caller must
    then require the frequency explicitly instead of guessing.
    """

    index = translate_index(_require_trade_index(resolved))
    if index.indexType == IndexType.Overnight:
        return int(Frequency.Annual)
    return _frequency_from_period(index.tenor)


# ---------------------------------------------------------------------------
# Small read helpers
# ---------------------------------------------------------------------------


_F = TypeVar("_F", bound=Callable[..., Any])


def _scoped(error: DetailedErrorFactory, label: str, detail_key: str) -> Callable[[_F], _F]:
    """Run a ``translate_*`` function inside a :func:`reading` scope for its entity.

    Every strict reader called inside reports its failure as ``error`` with
    ``{detail_key: <entity name>}`` in the details.
    """

    def decorate(fn: _F) -> _F:
        @functools.wraps(fn)
        def wrapper(entity: Any, *args: Any, **kwargs: Any) -> Any:  # noqa: ANN401
            name = getattr(entity, "name", None)
            with reading(error, f"{label} {name!r}", **{detail_key: name}):
                return fn(entity, *args, **kwargs)

        return cast("_F", wrapper)

    return decorate


def _enum(enum_cls: type, value: object, default: int, field: str) -> int:
    """Read an enum field by engine member name; absent → ``default``, unknown → 422.

    Delegates to :func:`~quantra_orchestrator.pricing._readers.enum_value`: the
    error class and location come from the enclosing :func:`reading` scope.
    """

    return enum_value(enum_cls, value, default, field)


def _int(value: object, default: int, field: str) -> int:
    """Read an integer field; absent → ``default``; anything but a number → 422."""

    return int_value(value, default, field)


def _float(value: object, default: float, field: str) -> float:
    """Read a number field; absent → ``default``; strings / booleans → 422."""

    return float_value(value, default, field)


def _req_enum(enum_cls: type, inner: Mapping[str, Any], key: str) -> int:
    """A REQUIRED convention enum of a curve point / market object (absent → 422)."""

    if inner.get(key) is None:
        raise missing(key, f"required; one of the {enum_cls.__name__} names")
    return enum_value(enum_cls, inner.get(key), 0, key)


def _req_int(inner: Mapping[str, Any], key: str) -> int:
    """A REQUIRED non-negative integer convention (fixing / settlement days)."""

    if inner.get(key) is None:
        raise missing(key, "required (whole number of business days)")
    return int_value(inner.get(key), 0, key, minimum=0)


def _bool(value: object, default: bool, field: str) -> bool:
    """Read a JSON boolean; absent → ``default``; ``"false"`` / ``0`` → 422."""

    return bool_value(value, default, field)


def _first_str(inner: Mapping[str, Any], keys: tuple[str, ...]) -> str | None:
    for key in keys:
        value = inner.get(key)
        if isinstance(value, str) and value:
            return value
    return None


def _require_str(inner: Mapping[str, Any], key: str, kind: str) -> str:
    value = inner.get(key)
    if isinstance(value, str) and value:
        return value
    raise CurveTranslationError(
        f"{kind} point is missing the required string field {key!r}.",
        details=[{"helper_kind": kind, "missing_field": key}],
    )


def _require_int(inner: Mapping[str, Any], key: str, kind: str) -> int:
    value = inner.get(key)
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise CurveTranslationError(
            f"{kind} point is missing the required numeric field {key!r}.",
            details=[{"helper_kind": kind, "missing_field": key}],
        )
    return int(value)


def _require_tenor(inner: Mapping[str, Any], kind: str) -> PeriodT:
    """Read a REQUIRED tenor: ``"5Y"``, ``{n, unit}`` or ``tenor_number`` + ``tenor_time_unit``.

    The unit must be a known one (``Days``/``Weeks``/``Months``/``Years`` or
    ``D``/``W``/``M``/``Y``, case-insensitive) and ``n`` a positive integer;
    ``{"n": 6, "unit": "M"}`` is six months, never six years.
    """

    period = period_from_fields(inner)
    if period is None:
        raise CurveTranslationError(
            f"{kind} point is missing the required tenor "
            "(``tenor: '5Y'`` / ``{n, unit}`` or ``tenor_number``/``tenor_time_unit``).",
            details=[{"helper_kind": kind, "missing_field": "tenor"}],
        )
    n, unit = period
    if n <= 0:
        raise invalid("tenor", inner.get("tenor", n), "a pillar tenor must be positive")
    return make_period(n, unit)


def _index_ref_id(raw: object, field: str = "float_index") -> str:
    """The index id a helper ``{"id": ...}`` ref (or a bare id string) points at.

    Required: a helper without an index reference has no defined float leg, so
    it is a 422 naming the field, never a placeholder index.
    """

    candidate = raw.get("id") if isinstance(raw, Mapping) else raw
    if isinstance(candidate, str) and candidate:
        return candidate
    raise IndexTranslationError(
        f"Curve helper field {field!r} must reference the index the helper's float "
        'leg fixes on ({"id": "<index id>"}, e.g. "EURIBOR_6M" or "SOFR"); '
        f"got {raw!r}.",
        details=[{"field": field, "value": raw, "reason": "index reference required"}],
    )


def _index_ref(raw: object, field: str = "float_index") -> IndexRefT:
    """Build an ``IndexRef`` from a required ``{"id": ...}`` helper reference."""

    ref = IndexRefT()
    ref.id = _index_ref_id(raw, field)
    return ref


# ---------------------------------------------------------------------------
# Per-kind structural builders (value field is applied separately)
# ---------------------------------------------------------------------------


def _helper_deps(inner: Mapping[str, Any]) -> HelperDependenciesT | None:
    """Read ``deps: {discount_curve: {id}, projection_curve: {id}}`` (dual-curve bootstrap).

    ``discount_curve`` names the curve the helper's swap is discounted on while
    this curve is bootstrapped (an IBOR curve under OIS discounting). The ids
    are checked against the request's curves after translation
    (:func:`_resolve_helper_deps`).
    """

    raw = inner.get("deps")
    if raw is None:
        return None
    if not isinstance(raw, Mapping):
        raise invalid("deps", raw, "expected {discount_curve: {id}, projection_curve: {id}}")
    unknown = sorted(k for k in raw if k not in ("discount_curve", "projection_curve"))
    if unknown:
        raise invalid(f"deps.{unknown[0]}", raw.get(unknown[0]), "unknown dependency")
    deps = HelperDependenciesT()
    for key, attr in (("discount_curve", "discountCurve"), ("projection_curve", "projectionCurve")):
        ref = raw.get(key)
        if ref is None:
            continue
        candidate = ref.get("id") if isinstance(ref, Mapping) else ref
        if not isinstance(candidate, str) or not candidate:
            raise invalid(f"deps.{key}", ref, 'expected {"id": "<curve id>"}')
        curve_ref = CurveRefT()
        curve_ref.id = candidate
        setattr(deps, attr, curve_ref)
    if deps.discountCurve is None and deps.projectionCurve is None:
        return None
    return deps


def _build_deposit(inner: Mapping[str, Any]) -> DepositHelperT:
    h = DepositHelperT()
    h.tenor = _require_tenor(inner, "DepositHelper")
    h.fixingDays = _req_int(inner, "fixing_days")
    h.calendar = _req_enum(Calendar, inner, "calendar")
    h.businessDayConvention = _enum(
        BusinessDayConvention,
        inner.get("business_day_convention"),
        BusinessDayConvention.ModifiedFollowing,
        "business_day_convention",
    )
    h.dayCounter = _req_enum(DayCounter, inner, "day_counter")
    return h


def _build_swap(inner: Mapping[str, Any]) -> SwapHelperT:
    h = SwapHelperT()
    h.tenor = _require_tenor(inner, "SwapHelper")
    h.calendar = _req_enum(Calendar, inner, "calendar")
    h.swFixedLegFrequency = _req_enum(Frequency, inner, "sw_fixed_leg_frequency")
    h.swFixedLegConvention = _enum(
        BusinessDayConvention,
        inner.get("sw_fixed_leg_convention"),
        BusinessDayConvention.ModifiedFollowing,
        "sw_fixed_leg_convention",
    )
    h.swFixedLegDayCounter = _req_enum(DayCounter, inner, "sw_fixed_leg_day_counter")
    h.floatIndex = _index_ref(inner.get("float_index"))
    h.deps = _helper_deps(inner)
    h.spread = _float(inner.get("spread"), 0.0, "spread")
    h.fwdStartDays = _int(inner.get("fwd_start_days"), 0, "fwd_start_days")
    return h


def _build_fra(inner: Mapping[str, Any]) -> FRAHelperT:
    h = FRAHelperT()
    h.monthsToStart = _require_int(inner, "months_to_start", "FRAHelper")
    h.monthsToEnd = _require_int(inner, "months_to_end", "FRAHelper")
    h.fixingDays = _req_int(inner, "fixing_days")
    h.calendar = _req_enum(Calendar, inner, "calendar")
    h.businessDayConvention = _enum(
        BusinessDayConvention,
        inner.get("business_day_convention"),
        BusinessDayConvention.ModifiedFollowing,
        "business_day_convention",
    )
    h.dayCounter = _req_enum(DayCounter, inner, "day_counter")
    return h


def _build_future(inner: Mapping[str, Any]) -> FutureHelperT:
    h = FutureHelperT()
    h.futureStartDate = _require_str(inner, "future_start_date", "FutureHelper")
    h.futureMonths = _int(inner.get("future_months"), 3, "future_months")
    h.calendar = _req_enum(Calendar, inner, "calendar")
    h.businessDayConvention = _enum(
        BusinessDayConvention,
        inner.get("business_day_convention"),
        BusinessDayConvention.ModifiedFollowing,
        "business_day_convention",
    )
    h.dayCounter = _req_enum(DayCounter, inner, "day_counter")
    h.convexityAdjustment = _float(inner.get("convexity_adjustment"), 0.0, "convexity_adjustment")
    return h


def _build_bond(inner: Mapping[str, Any]) -> BondHelperT:
    schedule_raw = inner.get("schedule")
    schedule: Mapping[str, Any] = schedule_raw if isinstance(schedule_raw, Mapping) else {}
    sched = ScheduleT()
    sched.effectiveDate = _require_str(schedule, "effective_date", "BondHelper.schedule")
    sched.terminationDate = _require_str(schedule, "termination_date", "BondHelper.schedule")
    sched.calendar = _req_enum(Calendar, schedule, "calendar")
    sched.frequency = _req_enum(Frequency, schedule, "frequency")
    sched.convention = _enum(
        BusinessDayConvention,
        schedule.get("convention"),
        BusinessDayConvention.ModifiedFollowing,
        "convention",
    )
    sched.terminationDateConvention = _enum(
        BusinessDayConvention,
        schedule.get("termination_date_convention"),
        BusinessDayConvention.ModifiedFollowing,
        "termination_date_convention",
    )
    sched.dateGenerationRule = _enum(
        DateGenerationRule,
        schedule.get("date_generation_rule"),
        DateGenerationRule.Forward,
        "date_generation_rule",
    )
    # Presence-required since engine 0.5.0 (#118); False == the engine-0.2.0
    # default (the field was never emitted before, so the engine always read
    # False). An explicit user value is honored like every other schedule field.
    sched.endOfMonth = _bool(schedule.get("end_of_month"), False, "end_of_month")

    h = BondHelperT()
    h.schedule = sched
    h.settlementDays = _req_int(inner, "settlement_days")
    h.faceAmount = _float(inner.get("face_amount"), 100.0, "face_amount")
    if inner.get("coupon_rate") is None:
        raise missing("coupon_rate", "required (decimal; 0 for a zero-coupon bond)")
    h.couponRate = _float(inner.get("coupon_rate"), 0.0, "coupon_rate")
    h.dayCounter = _req_enum(DayCounter, inner, "day_counter")
    h.businessDayConvention = _enum(
        BusinessDayConvention,
        inner.get("business_day_convention"),
        BusinessDayConvention.ModifiedFollowing,
        "business_day_convention",
    )
    h.redemption = _float(inner.get("redemption"), 100.0, "redemption")
    h.issueDate = _require_str(inner, "issue_date", "BondHelper")
    return h


def _ois_non_negative_int(inner: Mapping[str, Any], key: str, kind: str) -> int:
    """Read an optional non-negative int helper field (absent → 0, negative → 422).

    Absent means "the stored point predates the engine's overnight helper
    parameters" and 0 is the exact legacy value for every field this reads
    (see :func:`_apply_ois_overnight_params`).
    """

    return int_value(inner.get(key), 0, key, minimum=0)


def _ois_averaging_method(inner: Mapping[str, Any], kind: str) -> int:
    """Read ``averaging_method`` strictly: Compound | Simple, absent → Compound.

    Unlike the loose convention enums, an unrecognised averaging method is a
    typed 422 rather than a silent fallback: Compound-vs-Simple changes the
    bootstrapped curve, so a typo must not silently price as Compound.
    Absent → Compound (the exact <=0.5.0 engine behavior; see
    :func:`_apply_ois_overnight_params`).
    """

    raw = inner.get("averaging_method")
    if raw is None:
        return int(RateAveragingType.Compound)
    if not isinstance(raw, bool) and isinstance(raw, int):
        if raw in (RateAveragingType.Compound, RateAveragingType.Simple):
            return raw
    elif isinstance(raw, str):
        member = getattr(RateAveragingType, raw, None)
        if isinstance(member, int):
            return member
    raise CurveTranslationError(
        f"{kind} point field 'averaging_method' must be 'Compound' or 'Simple' (got {raw!r}).",
        details=[{"helper_kind": kind, "field": "averaging_method", "value": raw}],
    )


def _apply_ois_overnight_params(
    inner: Mapping[str, Any], h: OISHelperT | DatedOISHelperT, kind: str
) -> None:
    """Emit the five engine-0.6 overnight params, REQUIRED on the wire.

    ``payment_lag`` / ``averaging_method`` / ``lookback_days`` /
    ``lockout_days`` / ``apply_observation_shift`` became required helper
    fields in engine 0.6 (an omitted convention is an error, never a silent
    default). All five are always assigned here — the presence-based bindings
    then serialize each one explicitly even at its zero/false value.

    LEGACY-COMPAT: a stored curve whose OIS points predate engine 0.6 lacks
    these keys; we emit the exact values the <=0.5.0 engine applied silently
    (its 5-arg QuantLib ``OISRateHelper`` call → QuantLib defaults):
    ``payment_lag=0``, ``averaging_method=Compound``, ``lookback_days=0``
    (wire 0 = "no lookback" → QuantLib ``Null``, the engine maps it),
    ``lockout_days=0``, ``apply_observation_shift=False``. Do not change
    these — they are the 0.5.0-parity contract for stored curves.
    """

    h.paymentLag = _ois_non_negative_int(inner, "payment_lag", kind)
    h.averagingMethod = _ois_averaging_method(inner, kind)
    h.lookbackDays = _ois_non_negative_int(inner, "lookback_days", kind)
    h.lockoutDays = _ois_non_negative_int(inner, "lockout_days", kind)
    h.applyObservationShift = _bool(
        inner.get("apply_observation_shift"), False, "apply_observation_shift"
    )


def _build_ois(inner: Mapping[str, Any]) -> OISHelperT:
    h = OISHelperT()
    h.tenor = _require_tenor(inner, "OISHelper")
    h.overnightIndex = _index_ref(inner.get("overnight_index"), "overnight_index")
    h.deps = _helper_deps(inner)
    h.settlementDays = _req_int(inner, "settlement_days")
    h.calendar = _req_enum(Calendar, inner, "calendar")
    h.fixedLegFrequency = _enum(
        Frequency, inner.get("fixed_leg_frequency"), Frequency.Annual, "fixed_leg_frequency"
    )
    h.fixedLegConvention = _enum(
        BusinessDayConvention,
        inner.get("fixed_leg_convention"),
        BusinessDayConvention.ModifiedFollowing,
        "fixed_leg_convention",
    )
    # Deprecated/accepted-but-unused on engine >=0.6 (no QuantLib overload
    # takes it); still accepted from the stored point and emitted for
    # backward compatibility — the engine ignores it.
    h.fixedLegDayCounter = _enum(
        DayCounter,
        inner.get("fixed_leg_day_counter"),
        DayCounter.Actual365Fixed,
        "fixed_leg_day_counter",
    )
    _apply_ois_overnight_params(inner, h, "OISHelper")
    return h


def _build_dated_ois(inner: Mapping[str, Any]) -> DatedOISHelperT:
    h = DatedOISHelperT()
    h.startDate = _require_str(inner, "start_date", "DatedOISHelper")
    h.endDate = _require_str(inner, "end_date", "DatedOISHelper")
    h.overnightIndex = _index_ref(inner.get("overnight_index"), "overnight_index")
    h.deps = _helper_deps(inner)
    h.settlementDays = _req_int(inner, "settlement_days")
    h.calendar = _req_enum(Calendar, inner, "calendar")
    # Required since engine 0.6 (the dated helper's payment frequency was
    # previously hardcoded Annual engine-side); Annual == the exact legacy
    # behavior for stored points that lack the key.
    h.fixedLegFrequency = _enum(
        Frequency, inner.get("fixed_leg_frequency"), Frequency.Annual, "fixed_leg_frequency"
    )
    h.fixedLegConvention = _enum(
        BusinessDayConvention,
        inner.get("fixed_leg_convention"),
        BusinessDayConvention.ModifiedFollowing,
        "fixed_leg_convention",
    )
    # Deprecated/accepted-but-unused on engine >=0.6 — see _build_ois.
    h.fixedLegDayCounter = _enum(
        DayCounter,
        inner.get("fixed_leg_day_counter"),
        DayCounter.Actual365Fixed,
        "fixed_leg_day_counter",
    )
    _apply_ois_overnight_params(inner, h, "DatedOISHelper")
    return h


def _curve_ref(raw: object, field_name: str, kind: str) -> CurveRefT:
    """Build a REQUIRED ``CurveRef`` from a ``{"id": ...}`` ref (or a bare id string).

    The FX-implied helpers reference OTHER curves of the request by id (the
    engine bootstraps them first, whatever the ``rates.curves`` order). A
    missing / empty reference is a 422 naming the field — the engine would
    reject it anyway, but with a JSON-parser message.
    """

    candidate = raw.get("id") if isinstance(raw, Mapping) else raw
    if not isinstance(candidate, str) or not candidate:
        raise CurveTranslationError(
            f"{kind} point is missing the required curve reference {field_name!r} "
            '(``{"id": "<curve id>"}``).',
            details=[{"helper_kind": kind, "missing_field": field_name}],
        )
    ref = CurveRefT()
    ref.id = candidate
    return ref


def _optional_curve_ref(raw: object) -> CurveRefT | None:
    candidate = raw.get("id") if isinstance(raw, Mapping) else raw
    if not isinstance(candidate, str) or not candidate:
        return None
    ref = CurveRefT()
    ref.id = candidate
    return ref


def _require_bool(inner: Mapping[str, Any], key: str, kind: str) -> bool:
    value = inner.get(key)
    if not isinstance(value, bool):
        raise CurveTranslationError(
            f"{kind} point is missing the required boolean field {key!r}.",
            details=[{"helper_kind": kind, "missing_field": key}],
        )
    return value


def _build_fx_swap(inner: Mapping[str, Any]) -> FxSwapHelperT:
    """Engine 0.9.0 ``FxSwapHelper`` (QuantLib ``FxSwapRateHelper``).

    Bootstraps the discount curve of the NON-collateral currency of a pair from
    FX swap points given the spot (``fx_spot`` id in ``Pricing.fx.spots``) and
    the collateral currency's discount curve (``collateral_curve`` ref). Every
    field is presence-required engine-side; the value (``fx_points`` or a
    resolved ``quote_id``) is applied by :func:`_apply_value`.
    """

    h = FxSwapHelperT()
    h.tenor = _require_tenor(inner, "FxSwapHelper")
    h.fxSpot = _require_str(inner, "fx_spot", "FxSwapHelper")
    h.endOfMonth = _require_bool(inner, "end_of_month", "FxSwapHelper")
    h.collateralCurrency = _require_str(inner, "collateral_currency", "FxSwapHelper")
    h.collateralCurve = _curve_ref(
        inner.get("collateral_curve"), "collateral_curve", "FxSwapHelper"
    )
    return h


def _build_xccy_basis(inner: Mapping[str, Any]) -> CrossCcyBasisHelperT:
    """Engine 0.9.0 ``CrossCcyBasisHelper`` (``ConstNotionalCrossCurrencyBasisSwapRateHelper``).

    Two floating legs (``base_index`` / ``quote_index``, each with its own
    forwarding curve); EXACTLY ONE of ``base_discount_curve`` /
    ``quote_discount_curve`` names the collateral currency's discount curve, the
    other leg is discounted with the curve being bootstrapped (the engine rejects
    both-or-neither). ``payment_frequency`` is optional (required engine-side
    only when an index is overnight); ``mtm_reset`` must be ``false``. The value
    (``spread`` or a resolved ``quote_id``) is applied by :func:`_apply_value`.
    """

    kind = "CrossCcyBasisHelper"
    h = CrossCcyBasisHelperT()
    h.tenor = _require_tenor(inner, kind)
    h.fxSpot = _require_str(inner, "fx_spot", kind)
    h.baseIndex = _index_ref(inner.get("base_index"), "base_index")
    h.quoteIndex = _index_ref(inner.get("quote_index"), "quote_index")
    h.baseForwardingCurve = _curve_ref(
        inner.get("base_forwarding_curve"), "base_forwarding_curve", kind
    )
    h.quoteForwardingCurve = _curve_ref(
        inner.get("quote_forwarding_curve"), "quote_forwarding_curve", kind
    )
    base_disc = _optional_curve_ref(inner.get("base_discount_curve"))
    quote_disc = _optional_curve_ref(inner.get("quote_discount_curve"))
    if (base_disc is None) == (quote_disc is None):
        raise CurveTranslationError(
            f"{kind} point must name exactly one of ``base_discount_curve`` / "
            "``quote_discount_curve`` (the collateral currency's discount curve).",
            details=[{"helper_kind": kind, "field": "base_discount_curve|quote_discount_curve"}],
        )
    h.baseDiscountCurve = base_disc
    h.quoteDiscountCurve = quote_disc
    h.spreadOnBaseLeg = _require_bool(inner, "spread_on_base_leg", kind)
    raw_freq = inner.get("payment_frequency")
    if raw_freq is not None:
        freq = getattr(Frequency, raw_freq, None) if isinstance(raw_freq, str) else None
        if not isinstance(freq, int):
            raise CurveTranslationError(
                f"{kind} point field 'payment_frequency' is not a known Frequency "
                f"(got {raw_freq!r}).",
                details=[{"helper_kind": kind, "field": "payment_frequency", "value": raw_freq}],
            )
        h.paymentFrequency = freq
    h.paymentLag = _ois_non_negative_int(inner, "payment_lag", kind)
    h.calendar = _enum(Calendar, inner.get("calendar"), Calendar.TARGET, "calendar")
    h.businessDayConvention = _enum(
        BusinessDayConvention,
        inner.get("business_day_convention"),
        BusinessDayConvention.ModifiedFollowing,
        "business_day_convention",
    )
    h.endOfMonth = _require_bool(inner, "end_of_month", kind)
    h.mtmReset = _bool(inner.get("mtm_reset"), False, "mtm_reset")
    return h


@dataclass(frozen=True)
class _HelperSpec:
    """One row of the helper-kind map: the FB union tag + the structural builder."""

    union: int
    build: Callable[[Mapping[str, Any]], object]


_HELPER_SPECS: Final[dict[str, _HelperSpec]] = {
    "DepositHelper": _HelperSpec(Point.DepositHelper, _build_deposit),
    "SwapHelper": _HelperSpec(Point.SwapHelper, _build_swap),
    "FRAHelper": _HelperSpec(Point.FRAHelper, _build_fra),
    "FutureHelper": _HelperSpec(Point.FutureHelper, _build_future),
    "BondHelper": _HelperSpec(Point.BondHelper, _build_bond),
    "OISHelper": _HelperSpec(Point.OISHelper, _build_ois),
    "DatedOISHelper": _HelperSpec(Point.DatedOISHelper, _build_dated_ois),
    "FxSwapHelper": _HelperSpec(Point.FxSwapHelper, _build_fx_swap),
    "CrossCcyBasisHelper": _HelperSpec(Point.CrossCcyBasisHelper, _build_xccy_basis),
}

# Logical value field → FB Object-API attribute name.
_FB_VALUE_FIELD: Final[dict[str, str]] = {
    "rate": "rate",
    "price": "price",
    "futures_price": "futuresPrice",
    "fx_points": "fxPoints",
    "spread": "spread",
}

# Per-kind inline value keys (in priority order). The FX helpers carry their
# quote in a kind-specific field (``fx_points`` / ``spread``) — never ``rate``;
# every other helper keeps the rate / price / futures_price triple. Keyed per
# kind so a SwapHelper's own ``spread`` (a convention, not its quote) is never
# mistaken for the value.
_INLINE_VALUE_KEYS: Final[dict[str, tuple[str, ...]]] = {
    "FxSwapHelper": ("fx_points",),
    "CrossCcyBasisHelper": ("spread",),
}
_DEFAULT_INLINE_VALUE_KEYS: Final[tuple[str, ...]] = ("rate", "price", "futures_price")

_QUOTE_KEYS: Final[tuple[str, ...]] = ("quote_id", "quoteId")


def _value_target(kind: str, inner: Mapping[str, Any]) -> str:
    """Pick the FB value field a substituted quote writes into (mirrors the portal).

    See ``curve-quote-resolution.ts``: a BondHelper writes ``price`` and a
    FutureHelper writes ``futures_price`` *unless* the point already carries a
    ``rate`` key, in which case the value is a rate.
    """

    if kind == "BondHelper" and "rate" not in inner:
        return "price"
    if kind == "FutureHelper" and "rate" not in inner:
        return "futures_price"
    if kind in _INLINE_VALUE_KEYS:
        return _INLINE_VALUE_KEYS[kind][0]
    return "rate"


def _split_point(raw: Mapping[str, Any]) -> tuple[object, Mapping[str, Any]]:
    """Return ``(kind, inner)`` for a curve point, wrapped or flat.

    Wrapped: ``{"point_type": "...", "point": {...}}`` (the portal storage
    shape). Flat: the helper fields at the top level alongside ``point_type``.
    """

    kind = raw.get("point_type") or raw.get("pointType")
    nested = raw.get("point")
    if isinstance(nested, Mapping):
        return kind, nested
    return kind, {k: v for k, v in raw.items() if k not in ("point_type", "pointType")}


def _apply_value(
    kind: str,
    inner: Mapping[str, Any],
    point_t: object,
    quote_map: Mapping[str, float],
    missing_quotes: list[str],
) -> None:
    """Write the point's value into the right FB field; drop ``quote_id``.

    The FB helper carries a native ``quoteId`` field, but the
    engine must never see one — so we only ever set the *value* field and leave
    ``quoteId`` unset. An unresolved ``quote_id`` is appended to
    ``missing_quotes`` (batched into one 422 by the caller); a point with no
    value source at all is a curve-translation error.
    """

    quote_id = _first_str(inner, _QUOTE_KEYS)
    if quote_id is not None:
        if quote_id in quote_map:
            target = _value_target(kind, inner)
            setattr(point_t, _FB_VALUE_FIELD[target], float(quote_map[quote_id]))
        else:
            missing_quotes.append(quote_id)
        return

    value_keys = _INLINE_VALUE_KEYS.get(kind, _DEFAULT_INLINE_VALUE_KEYS)
    for logical in value_keys:
        candidate = inner.get(logical)
        if not isinstance(candidate, bool) and isinstance(candidate, (int, float)):
            setattr(point_t, _FB_VALUE_FIELD[logical], float(candidate))
            return

    raise CurveTranslationError(
        f"{kind} point has neither a ``quote_id`` nor an inline value "
        f"({' / '.join(f'``{k}``' for k in value_keys)}).",
        details=[{"helper_kind": kind}],
    )


def _translate_point(
    raw: Mapping[str, Any],
    quote_map: Mapping[str, float],
    missing_quotes: list[str],
) -> tuple[int, object]:
    """Translate one curve point → ``(Point union tag, helper *T)``."""

    kind, inner = _split_point(raw)
    if not isinstance(kind, str) or kind not in _HELPER_SPECS:
        raise UnknownHelperKindError(kind)
    spec = _HELPER_SPECS[kind]
    point_t = spec.build(inner)
    _apply_value(kind, inner, point_t, quote_map, missing_quotes)
    return spec.union, point_t


# ---------------------------------------------------------------------------
# Value-based curve points (engine 0.5.0 direct-data curves)
# ---------------------------------------------------------------------------
# ``bootstrap_trait`` ``InterpolatedZero`` / ``InterpolatedDiscount`` /
# ``InterpolatedFwd`` curves carry explicit VALUE points (``ZeroRatePoint`` /
# ``DiscountFactorPoint`` / ``ForwardRatePoint``) instead of rate helpers: the
# engine interpolates the values directly (QuantLib ``InterpolatedZeroCurve``
# / ``InterpolatedDiscountCurve`` / ``InterpolatedForwardCurve``) with no
# bootstrap. The app-level point shape mirrors the wire PLUS an optional
# ``quote_id`` (exactly one of inline value | ``quote_id`` per point); the
# quote is resolved through the SAME MD walker as helper quotes and the
# resolved number is emitted inline — the engine never sees a quote id
# .
#
# Validation mirrors the engine's rules pre-flight (typed 422s instead of an
# engine 400/masked QuantLib error): trait/point family coherence (no
# auto-dispatch, no mixing), a date or a positive tenor per point, finite
# values, uniform compounding/frequency across zero points, discount factors
# in (0, 1] with the first point exactly 1.0 at the curve reference date, and
# strictly-increasing unique pillars (computed on the unadjusted tenor date —
# the engine applies the calendar/BDC adjustment; the pre-flight ordering
# check uses the raw pillar spacing, which real curves clear by weeks).
# Value curves reference no indices, so index registration skips them
# (they carry no entry in ``_HELPER_INDEX_REF_FIELDS``).


@dataclass(frozen=True)
class _ValuePointSpec:
    """One value-point family: FB union tag + required trait + value field."""

    kind: str
    union: int
    trait: int
    value_keys: tuple[str, ...]
    fb_attr: str
    build: Callable[[Mapping[str, Any]], object]


def _value_point_conventions(inner: Mapping[str, Any], point_t: object) -> None:
    """Apply the calendar / BDC shared by all three value-point kinds."""

    point_t.calendar = _enum(Calendar, inner.get("calendar"), Calendar.TARGET, "calendar")  # type: ignore[attr-defined]
    point_t.businessDayConvention = _enum(  # type: ignore[attr-defined]
        BusinessDayConvention,
        inner.get("business_day_convention"),
        BusinessDayConvention.ModifiedFollowing,
        "business_day_convention",
    )


def _build_zero_rate_point(inner: Mapping[str, Any]) -> ZeroRatePointT:
    p = ZeroRatePointT()
    _value_point_conventions(inner, p)
    p.compounding = _enum(
        Compounding, inner.get("compounding"), Compounding.Continuous, "compounding"
    )
    p.frequency = _enum(Frequency, inner.get("frequency"), Frequency.Annual, "frequency")
    return p


def _build_discount_factor_point(inner: Mapping[str, Any]) -> DiscountFactorPointT:
    p = DiscountFactorPointT()
    _value_point_conventions(inner, p)
    return p


def _build_forward_rate_point(inner: Mapping[str, Any]) -> ForwardRatePointT:
    p = ForwardRatePointT()
    _value_point_conventions(inner, p)
    return p


_VALUE_POINT_SPECS: Final[dict[str, _ValuePointSpec]] = {
    "ZeroRatePoint": _ValuePointSpec(
        kind="ZeroRatePoint",
        union=Point.ZeroRatePoint,
        trait=BootstrapTrait.InterpolatedZero,
        value_keys=("zero_rate", "zeroRate"),
        fb_attr="zeroRate",
        build=_build_zero_rate_point,
    ),
    "DiscountFactorPoint": _ValuePointSpec(
        kind="DiscountFactorPoint",
        union=Point.DiscountFactorPoint,
        trait=BootstrapTrait.InterpolatedDiscount,
        value_keys=("discount_factor", "discountFactor"),
        fb_attr="discountFactor",
        build=_build_discount_factor_point,
    ),
    "ForwardRatePoint": _ValuePointSpec(
        kind="ForwardRatePoint",
        union=Point.ForwardRatePoint,
        trait=BootstrapTrait.InterpolatedFwd,
        value_keys=("forward_rate", "forwardRate"),
        fb_attr="forwardRate",
        build=_build_forward_rate_point,
    ),
}

_VALUE_SPEC_BY_TRAIT: Final[dict[int, _ValuePointSpec]] = {
    spec.trait: spec for spec in _VALUE_POINT_SPECS.values()
}

_TRAIT_NAMES: Final[dict[int, str]] = {
    getattr(BootstrapTrait, name): name for name in dir(BootstrapTrait) if not name.startswith("_")
}


def _value_curve_error(
    reason: str, *, curve: str, point_index: int | None, rule: str, **extra: object
) -> CurveTranslationError:
    detail: dict[str, Any] = {"curve": curve, "rule": rule, **extra}
    if point_index is not None:
        detail["point_index"] = point_index
    return CurveTranslationError(reason, details=[detail])


def _value_point_pillar(
    inner: Mapping[str, Any],
    *,
    kind: str,
    curve_id: str,
    point_index: int,
    reference_date: date,
) -> tuple[date, str | None, PeriodT | None]:
    """Resolve one value point's pillar: explicit ISO date, or ref + tenor.

    Mirrors the engine's precedence (``date`` wins; else a positive ``tenor``
    is required). Returns ``(pillar, explicit_date, period)`` — exactly one of
    ``explicit_date`` / ``period`` is non-``None`` and is what the caller puts
    on the wire. The tenor pillar is the UNADJUSTED anchor used only for the
    pre-flight ordering/uniqueness check — the engine applies the point's
    calendar/BDC adjustment when it builds the curve.
    """

    raw_date = inner.get("date")
    if isinstance(raw_date, str) and raw_date:
        try:
            return date.fromisoformat(raw_date[:10]), raw_date[:10], None
        except ValueError:
            raise _value_curve_error(
                f"{kind} point {point_index} of curve {curve_id} has an invalid "
                f"``date`` {raw_date!r} (expected YYYY-MM-DD).",
                curve=curve_id,
                point_index=point_index,
                rule="invalid_date",
            ) from None
    try:
        period = _require_tenor(inner, kind)
    except CurveTranslationError as exc:
        raise _value_curve_error(
            f"{kind} point {point_index} of curve {curve_id} requires a "
            "``date`` or a positive ``tenor``.",
            curve=curve_id,
            point_index=point_index,
            rule="missing_pillar",
        ) from exc
    n = int(period.n or 0)
    if n <= 0:
        raise _value_curve_error(
            f"{kind} point {point_index} of curve {curve_id} requires a "
            "``date`` or a positive ``tenor``.",
            curve=curve_id,
            point_index=point_index,
            rule="missing_pillar",
        )
    unit = int(period.unit or 0)
    if unit == TimeUnit.Days:
        return reference_date + timedelta(days=n), None, period
    if unit == TimeUnit.Weeks:
        return reference_date + timedelta(weeks=n), None, period
    if unit in (TimeUnit.Months, TimeUnit.Years):
        months = n * 12 if unit == TimeUnit.Years else n
        total = reference_date.month - 1 + months
        year = reference_date.year + total // 12
        month = total % 12 + 1
        day = min(reference_date.day, monthrange(year, month)[1])
        return date(year, month, day), None, period
    raise _value_curve_error(
        f"{kind} point {point_index} of curve {curve_id} has an unsupported "
        "tenor unit (use Days / Weeks / Months / Years).",
        curve=curve_id,
        point_index=point_index,
        rule="unsupported_tenor_unit",
    )


def _value_point_value(
    spec: _ValuePointSpec,
    inner: Mapping[str, Any],
    quote_map: Mapping[str, float],
    missing_quotes: list[str],
    *,
    curve_id: str,
    point_index: int,
) -> float | None:
    """Resolve one value point's number: exactly one of inline value | quote.

    Returns ``None`` when the point references a quote the MD walker could not
    resolve — the id is appended to ``missing_quotes`` and the caller's
    existing batched quote-resolution 422 fires (family-level numeric checks
    skip the point).
    """

    quote_id = _first_str(inner, _QUOTE_KEYS)
    raw_value = None
    for key in spec.value_keys:
        candidate = inner.get(key)
        if candidate is not None:
            raw_value = candidate
            break
    if quote_id is not None and raw_value is not None:
        raise _value_curve_error(
            f"{spec.kind} point {point_index} of curve {curve_id} carries BOTH "
            f"an inline ``{spec.value_keys[0]}`` and a ``quote_id`` — exactly "
            "one value source is allowed per point.",
            curve=curve_id,
            point_index=point_index,
            rule="ambiguous_value_source",
            quote_id=quote_id,
        )
    if quote_id is not None:
        if quote_id in quote_map:
            return float(quote_map[quote_id])
        missing_quotes.append(quote_id)
        return None
    if isinstance(raw_value, bool) or not isinstance(raw_value, (int, float)):
        raise _value_curve_error(
            f"{spec.kind} point {point_index} of curve {curve_id} has neither "
            f"a numeric ``{spec.value_keys[0]}`` nor a ``quote_id``.",
            curve=curve_id,
            point_index=point_index,
            rule="missing_value_source",
        )
    value = float(raw_value)
    if not isfinite(value):
        raise _value_curve_error(
            f"{spec.kind} point {point_index} of curve {curve_id}: "
            f"``{spec.value_keys[0]}`` must be finite.",
            curve=curve_id,
            point_index=point_index,
            rule="non_finite_value",
        )
    return value


def _validate_discount_factor(
    value: float, *, curve_id: str, point_index: int, reference_iso: str, explicit_date: str | None
) -> None:
    """Mirror the engine's DF rules: (0, 1]; first point exactly 1.0 at ref."""

    if value <= 0.0 or value > 1.0:
        raise _value_curve_error(
            f"DiscountFactorPoint {point_index} of curve {curve_id}: "
            f"``discount_factor`` must be in (0, 1], got {value!r}.",
            curve=curve_id,
            point_index=point_index,
            rule="discount_factor_out_of_range",
        )
    if point_index == 0:
        if value != 1.0:
            raise _value_curve_error(
                f"DiscountFactorPoint 0 of curve {curve_id}: the first "
                "(reference-date) point must carry a ``discount_factor`` of "
                f"exactly 1.0, got {value!r}.",
                curve=curve_id,
                point_index=0,
                rule="first_discount_factor_not_one",
            )
        if explicit_date != reference_iso:
            raise _value_curve_error(
                f"DiscountFactorPoint 0 of curve {curve_id} must sit AT the "
                f"curve reference date ({reference_iso}): give it "
                f'``date: "{reference_iso}"`` (got {explicit_date!r}).',
                curve=curve_id,
                point_index=0,
                rule="first_discount_point_not_at_reference",
            )


def _check_zero_convention(
    point_t: object,
    zero_convention: tuple[int, int] | None,
    *,
    curve_id: str,
    point_index: int,
) -> tuple[int, int]:
    """Enforce ONE compounding/frequency convention across the zero points."""

    convention = (int(point_t.compounding), int(point_t.frequency))  # type: ignore[attr-defined]
    if zero_convention is not None and convention != zero_convention:
        raise _value_curve_error(
            f"ZeroRatePoint {point_index} of curve {curve_id}: ``compounding`` "
            "and ``frequency`` must be identical across all points (a single "
            "interpolated zero curve carries ONE quoting convention).",
            curve=curve_id,
            point_index=point_index,
            rule="mixed_zero_conventions",
        )
    return convention


def _translate_value_curve_points(
    curve: ResolvedCurveLike,
    ts: TermStructureT,
    spec: _ValuePointSpec,
    quote_map: Mapping[str, float],
    missing_quotes: list[str],
) -> list[PointsWrapperT]:
    """Translate + validate a value curve's points (family already selected)."""

    curve_id = str(ts.id)
    _check_dated_value_curve(curve, as_of=str(ts.referenceDate))
    reference_iso = str(ts.referenceDate)
    reference = date.fromisoformat(reference_iso)
    trait_name = _TRAIT_NAMES.get(spec.trait, str(spec.trait))

    if not curve.points:
        raise _value_curve_error(
            f"Curve {curve_id}: bootstrap_trait {trait_name} requires at least one {spec.kind}.",
            curve=curve_id,
            point_index=None,
            rule="empty_points",
        )

    wrappers: list[PointsWrapperT] = []
    pillars: list[date] = []
    zero_convention: tuple[int, int] | None = None
    for index, raw in enumerate(curve.points):
        if not isinstance(raw, Mapping):
            raise CurveTranslationError(
                f"Curve {curve_id} point {index} is not an object.",
                details=[{"curve": curve_id, "point_index": index}],
            )
        kind, inner = _split_point(raw)
        if kind != spec.kind:
            raise _value_curve_error(
                f"Curve {curve_id}: bootstrap_trait {trait_name} builds from "
                f"{spec.kind}s but point {index} is a {kind!r} — value curves "
                "cannot mix point families.",
                curve=curve_id,
                point_index=index,
                rule="point_family_mismatch",
                expected_kind=spec.kind,
                actual_kind=kind,
            )
        with reading(point_index=index):
            point_t = spec.build(inner)

        pillar, explicit_date, period = _value_point_pillar(
            inner,
            kind=spec.kind,
            curve_id=curve_id,
            point_index=index,
            reference_date=reference,
        )
        if explicit_date is not None:
            point_t.date = explicit_date  # type: ignore[attr-defined]
        else:
            point_t.tenor = period  # type: ignore[attr-defined]
        pillars.append(pillar)

        value = _value_point_value(
            spec,
            inner,
            quote_map,
            missing_quotes,
            curve_id=curve_id,
            point_index=index,
        )
        if value is not None:
            setattr(point_t, spec.fb_attr, value)
            if spec.kind == "DiscountFactorPoint":
                _validate_discount_factor(
                    value,
                    curve_id=curve_id,
                    point_index=index,
                    reference_iso=reference_iso,
                    explicit_date=explicit_date,
                )

        if spec.kind == "ZeroRatePoint":
            zero_convention = _check_zero_convention(
                point_t, zero_convention, curve_id=curve_id, point_index=index
            )

        wrapper = PointsWrapperT()
        wrapper.pointType = spec.union
        wrapper.point = point_t
        wrappers.append(wrapper)

    for i in range(1, len(pillars)):
        if pillars[i] <= pillars[i - 1]:
            raise _value_curve_error(
                f"Curve {curve_id}: value-curve pillars must be strictly "
                f"increasing and unique; point {i} ({pillars[i].isoformat()}) "
                f"does not follow point {i - 1} ({pillars[i - 1].isoformat()}).",
                curve=curve_id,
                point_index=i,
                rule="pillars_not_sorted",
            )

    return wrappers


def _check_dated_value_curve(curve: ResolvedCurveLike, *, as_of: str) -> None:
    """A value curve with explicit pillar dates only prices on its own date."""

    stored = curve.reference_date
    if stored is None or stored.isoformat() == as_of:
        return
    for raw in curve.points:
        if isinstance(raw, Mapping):
            _, inner = _split_point(raw)
            if inner.get("date") is not None:
                raise AsOfMismatchError(
                    entity=str(curve.name),
                    kind="Curve",
                    reference_date=stored.isoformat(),
                    as_of=as_of,
                )


def resolved_curve_id(curve: ResolvedCurveLike) -> str:
    """Derive the stable engine-facing curve id from a resolved entity.

    The ``app.curves`` UUID as text when the curve came from a row, else the
    inline name. ``ResolvedCurve`` guarantees a non-empty name, so this never
    falls back to a canonical id.
    """

    return str(curve.id) if curve.id is not None else curve.name


@_scoped(CurveTranslationError, "Curve", "curve")
def translate_curve(
    curve: ResolvedCurveLike,
    quote_map: Mapping[str, float],
    *,
    default_reference_date: str,
    missing_quotes: list[str],
) -> TermStructureT:
    """Translate one resolved curve → a ``TermStructure`` with substituted points."""

    ts = TermStructureT()
    ts.id = resolved_curve_id(curve)
    # Anchored at the pricing date: helper quotes are resolved at ``as_of`` and
    # tenor pillars are relative to it. A value curve with explicit pillar
    # dates is checked against its own date below.
    ts.referenceDate = default_reference_date
    ts.dayCounter = _enum(DayCounter, curve.day_counter, DayCounter.Actual365Fixed, "day_counter")
    body = curve.body or {}
    ts.interpolator = _enum(
        Interpolator, body.get("interpolator"), Interpolator.LogLinear, "interpolator"
    )
    ts.bootstrapTrait = _enum(
        BootstrapTrait,
        body.get("bootstrap_trait") or body.get("bootstrapTrait"),
        BootstrapTrait.Discount,
        "bootstrap_trait",
    )

    # Value-based curves (InterpolatedZero / InterpolatedDiscount /
    # InterpolatedFwd): the trait selects the family explicitly — every point
    # must be the matching value point (mirrors the engine's family selector;
    # no auto-dispatch, no mixing).
    value_spec = _VALUE_SPEC_BY_TRAIT.get(int(ts.bootstrapTrait))
    if value_spec is not None:
        ts.points = _translate_value_curve_points(curve, ts, value_spec, quote_map, missing_quotes)
        return ts

    points: list[PointsWrapperT] = []
    for index, raw in enumerate(curve.points):
        if not isinstance(raw, Mapping):
            raise CurveTranslationError(
                f"Curve {ts.id} point {index} is not an object.",
                details=[{"curve": ts.id, "point_index": index}],
            )
        kind, _ = _split_point(raw)
        if isinstance(kind, str) and kind in _VALUE_POINT_SPECS:
            trait_name = _TRAIT_NAMES.get(int(ts.bootstrapTrait), str(ts.bootstrapTrait))
            raise _value_curve_error(
                f"Curve {ts.id}: bootstrap_trait {trait_name} builds from rate "
                f"helpers but point {index} is a {kind} — set bootstrap_trait "
                f"{_TRAIT_NAMES.get(_VALUE_POINT_SPECS[kind].trait)} for a "
                "value-based curve.",
                curve=str(ts.id),
                point_index=index,
                rule="point_family_mismatch",
                actual_kind=kind,
            )
        try:
            with reading(point_index=index):
                union, point_t = _translate_point(raw, quote_map, missing_quotes)
        except CurveTranslationError as exc:
            # Augment in place so the subclass (UnknownHelperKindError) and its
            # "escalate" semantics survive while the 422 detail gains location.
            exc.details = [
                {"curve": ts.id, "point_index": index, **detail} for detail in (exc.details or [{}])
            ]
            raise
        wrapper = PointsWrapperT()
        wrapper.pointType = union
        wrapper.point = point_t
        points.append(wrapper)
    ts.points = points
    return ts


# ---------------------------------------------------------------------------
# Vol-surface + model translation (swaption)
# ---------------------------------------------------------------------------
# swaption vol-surface minimal translatable contract
# ---------------------------------------------------------
# Per resolved vol surface (read off the product's ``ResolvedVolSurface``):
# * ``kind`` (**required**, strict) — the surface discriminator. The translator
#   maps ``SwaptionVolSpec`` (this section) and ``BlackVolSpec`` (the
#   equity section below); anything else (``OptionletVolSpec`` is cap/floor) →
#   :class:`UnknownVolSurfaceKindError` (→ 422). No canonical fallback
# * ``id`` / ``name`` — the per-trade reference id. ``ResolvedVolSurface``
#   always carries a ``name`` so an id is always derivable; never rejects.
# * ``payload.base`` (**required**) — the constant-vol envelope. Missing →
#   :class:`VolSurfaceTranslationError` (→ 422). Only the constant-vol
#   ``SwaptionVolConstantSpec`` path ships: the value source is read off ``base`` and
#   the structural ``swap_index_id`` / convention fields are read loosely. A
#   richer matrix / cube / SABR sub-shape carried alongside ``base`` is an
#   *extra* (preserved-ignored, forward-compat) — its full translation is a
#   follow-on; this is a minimal-contract read, not a canonical fallback.
# * a **value source** on ``base`` (**required**) — either a ``quote_id`` that
#   resolves against the MD map, or an inline value (``constant_vol``). An
#   unresolved ``quote_id`` → :class:`QuoteResolutionError` (→ 422, batched with
#   the curve quotes); neither present → :class:`VolSurfaceTranslationError`
#   (→ 422). The resolved value is written into
#   ``constantVol`` and ``quoteId`` is **never** left on the wire spec.
# * ``base`` convention fields (calendar / BDC / day-counter / volatility-type /
#   displacement / reference-date) and the surface ``swap_index_id`` — read by
#   FB enum member name / string when present, documented default otherwise
# (loose metadata). The live portal always sends these.
# * any **extra** field is preserved-but-ignored (forward-compat).
# The swaption *model* (``ResolvedSwaptionModel`` → ``ModelSpecT`` /
# ``SwaptionModelSpec``) is pure config (never MD-resolved): ``kind`` →
# ``IrModelType`` by member name (loose; default ``HullWhiteLattice``), the
# Hull-White knobs read off the payload, and the per-trade ``model`` ref honours
# the resolved entity id, never ``CANONICAL_MODEL_ID``.

DEFAULT_SWAP_INDEX_ID: Final[str] = "EUR_SWAP_6M"
"""Swap-index convention anchor a ``SwaptionVolSpec`` references when the
resolved surface body omits ``swap_index_id`` (matches the engine's known
swap index; loose metadata)."""

_VOL_SURFACE_KINDS: Final[frozenset[str]] = frozenset(
    {"SwaptionVolSpec", "BlackVolSpec", "SviVolSpec", "SsviVolSpec"}
)
"""Vol-surface ``kind`` discriminators the translator maps (swaption
``SwaptionVolSpec`` + equity ``BlackVolSpec`` / ``SviVolSpec`` / ``SsviVolSpec``)."""

_SWAP_INDEX_KEYS: Final[tuple[str, ...]] = ("swap_index_id", "swapIndexId")
_VOL_VALUE_KEYS: Final[tuple[str, ...]] = ("constant_vol", "constantVol")
_PAYLOAD_TYPE_KEYS: Final[tuple[str, ...]] = ("payload_type", "payloadType")
_SWAPTION_MATRIX_PAYLOAD_TYPE: Final[str] = "SwaptionVolAtmMatrixSpec"
_SWAPTION_SABR_CALIBRATE_PAYLOAD_TYPE: Final[str] = "SwaptionSabrCalibrateSpec"
_SWAPTION_CONSTANT_PAYLOAD_TYPE: Final[str] = "SwaptionVolConstantSpec"
_SWAPTION_SMILE_CUBE_PAYLOAD_TYPE: Final[str] = "SwaptionVolSmileCubeSpec"
_SWAPTION_SABR_PARAMS_PAYLOAD_TYPE: Final[str] = "SwaptionSabrParamsSpec"
_SWAPTION_PAYLOAD_TYPE_BY_SHAPE: Final[dict[str, str]] = {
    "Constant": _SWAPTION_CONSTANT_PAYLOAD_TYPE,
    "AtmMatrix2D": _SWAPTION_MATRIX_PAYLOAD_TYPE,
    "SmileCube3D": _SWAPTION_SMILE_CUBE_PAYLOAD_TYPE,
    "SabrParams": _SWAPTION_SABR_PARAMS_PAYLOAD_TYPE,
    "SabrCalibrate": _SWAPTION_SABR_CALIBRATE_PAYLOAD_TYPE,
}
"""``base.shape`` → swaption payload type, for a surface body that carries no
explicit ``payload_type`` (the portal's swaption pricing page flattens the
inner spec up to ``payload`` and drops the discriminator; the shape on the
base is then the only signal of which spec the surface is)."""


def resolved_vol_surface_id(vol_surface: ResolvedVolSurfaceLike) -> str:
    """Derive the stable engine-facing vol-surface id from a resolved entity.

    The ``app.vol_surfaces`` UUID as text when the surface came from a row, else
    the inline name. ``ResolvedVolSurface`` guarantees a non-empty name, so this
    never falls back to a canonical id.
    """

    return str(vol_surface.id) if vol_surface.id is not None else vol_surface.name


def resolved_model_id(model: ResolvedModelLike) -> str:
    """Derive the stable engine-facing model id from a resolved entity.

    The ``app.swaption_models`` UUID as text when the model came from a row,
    else the inline name. Never falls back to a canonical id.
    """

    return str(model.id) if model.id is not None else model.name


def _apply_vol_value(
    vol_surface: ResolvedVolSurfaceLike,
    base: IrVolBaseSpecT,
    base_raw: Mapping[str, Any],
    quote_map: Mapping[str, float],
    missing_quotes: list[str],
) -> None:
    """Write the surface's constant vol into ``base.constantVol``; drop ``quote_id``.

    The FB base carries a native ``quoteId`` field, but the
    engine must never see one — so we only ever set ``constantVol`` and leave
    ``quoteId`` unset. An unresolved ``quote_id`` is appended to
    ``missing_quotes`` (batched into one 422 by the caller); a base with no
    value source at all is a surface-translation error.
    """

    quote_id = _first_str(base_raw, _QUOTE_KEYS)
    if quote_id is not None:
        if quote_id in quote_map:
            base.constantVol = float(quote_map[quote_id])
        else:
            missing_quotes.append(quote_id)
        return

    for key in _VOL_VALUE_KEYS:
        candidate = base_raw.get(key)
        if not isinstance(candidate, bool) and isinstance(candidate, (int, float)):
            base.constantVol = float(candidate)
            return

    raise VolSurfaceTranslationError(
        "SwaptionVolSpec base has neither a ``quote_id`` nor an inline ``constant_vol`` value.",
        details=[{"vol_surface": resolved_vol_surface_id(vol_surface)}],
    )


def _swaption_base_raw(payload: Mapping[str, Any]) -> Mapping[str, Any] | None:
    """Locate a swaption surface's ``base`` envelope in either wire shape.

    The base may sit at the top level (``payload.base`` — the legacy / flat
    shape) or one level deeper under the inner payload (``payload.payload.base``
    — the shape the portal emits, where the outer ``payload`` carries
    ``swap_index_id`` + ``payload_type`` and the inner ``payload`` carries the
    concrete spec). Returns ``None`` when neither is a mapping.
    """

    base = payload.get("base")
    if isinstance(base, Mapping):
        return base
    inner = payload.get("payload")
    if isinstance(inner, Mapping):
        inner_base = inner.get("base")
        if isinstance(inner_base, Mapping):
            return inner_base
    return None


def _swaption_inner(payload: Mapping[str, Any]) -> Mapping[str, Any]:
    """Locate a swaption surface's concrete spec in either wire shape.

    Nested (the engine-style envelope the vol tools send): the outer
    ``payload`` carries ``swap_index_id`` + ``payload_type`` and the inner
    ``payload`` carries ``{base, expiries, ...}``. Flat (the portal's swaption
    pricing page): ``{base, expiries, ..., swap_index_id}`` directly.
    """

    inner = payload.get("payload")
    if isinstance(inner, Mapping):
        return inner
    return payload


def _swaption_vol_base(
    base_raw: Mapping[str, Any],
    *,
    default_reference_date: str,
    default_shape: int,
) -> IrVolBaseSpecT:
    """Build the shared ``IrVolBaseSpec`` envelope common to every swaption surface.

    Convention fields are read off ``base`` with documented defaults; the
    ``shape`` defaults to the caller's discriminant (Constant vs AtmMatrix2D) so
    the engine knows how to interpret the payload. The value source
    (``constantVol`` / quote) is applied by the per-payload caller, not here.
    """

    base = IrVolBaseSpecT()
    # Swaption vol inputs are tenor-relative (expiry x tenor): anchored at as_of.
    base.referenceDate = default_reference_date
    base.calendar = _enum(Calendar, base_raw.get("calendar"), Calendar.TARGET, "calendar")
    base.businessDayConvention = _enum(
        BusinessDayConvention,
        base_raw.get("business_day_convention"),
        BusinessDayConvention.ModifiedFollowing,
        "business_day_convention",
    )
    base.dayCounter = _enum(
        DayCounter, base_raw.get("day_counter"), DayCounter.Actual365Fixed, "day_counter"
    )
    base.shape = _enum(VolSurfaceShape, base_raw.get("shape"), default_shape, "shape")
    base.volatilityType = _enum(
        VolatilityType, base_raw.get("volatility_type"), VolatilityType.Lognormal, "volatility_type"
    )
    base.displacement = _float(base_raw.get("displacement"), 0.0, "displacement")
    return base


def _matrix_periods(
    raw: object,
    *,
    field: str,
    vol_surface: ResolvedVolSurfaceLike,
    spec_name: str = _SWAPTION_MATRIX_PAYLOAD_TYPE,
) -> list[PeriodT]:
    """Translate a matrix axis (``[{n, unit}, …]``) into a list of ``Period``."""

    if not isinstance(raw, list) or not raw:
        raise VolSurfaceTranslationError(
            f"{spec_name} surface is missing the required ``{field}`` axis.",
            details=[{"vol_surface": resolved_vol_surface_id(vol_surface), "missing_field": field}],
        )
    periods: list[PeriodT] = []
    for item in raw:
        if not isinstance(item, Mapping | str):
            raise VolSurfaceTranslationError(
                f"{spec_name} ``{field}`` axis entry is not a ``{{n, unit}}`` tenor.",
                details=[{"vol_surface": resolved_vol_surface_id(vol_surface), "field": field}],
            )
        try:
            n, unit = parse_period(item)
        except PeriodError as exc:
            raise invalid(field, item, str(exc)) from None
        periods.append(make_period(n, unit))
    return periods


def _reject_unresolved_quote_cells(
    raw: Mapping[str, Any],
    *,
    vol_surface: ResolvedVolSurfaceLike,
    spec_name: str,
    field: str,
) -> None:
    """Refuse a grid whose cells still link to market data.

    Quote-linked cells (a non-empty entry in the ``quote_ids`` array parallel to
    ``values``) must be resolved from market data before translation (the vol
    tools do it server-side, :mod:`quantra_orchestrator.pricing.vol_cell_quotes`).
    Translating the placeholder ``values`` instead would price on whatever the
    client put there (often 0), so this is a typed 422, never a silent number.
    """

    ids = raw.get("quote_ids", raw.get("quoteIds"))
    if not isinstance(ids, list):
        return
    linked = [i for i, q in enumerate(ids) if isinstance(q, str) and q.strip()]
    if linked:
        raise VolSurfaceTranslationError(
            f"{spec_name} ``{field}`` has {len(linked)} cell(s) linked to market-data "
            "quotes that were not resolved on this path; resolve them (or inline the "
            "values) before pricing.",
            details=[
                {
                    "vol_surface": resolved_vol_surface_id(vol_surface),
                    "field": field,
                    "linked_cells": linked[:20],
                }
            ],
        )


def _quote_matrix_2d(
    raw: object,
    *,
    vol_surface: ResolvedVolSurfaceLike,
    spec_name: str = _SWAPTION_MATRIX_PAYLOAD_TYPE,
    field: str = "vols",
) -> QuoteMatrix2DT:
    """Translate a ``{n_rows, n_cols, values}`` grid into a ``QuoteMatrix2D``.

    Inline values only: the engine never sees a ``quote_id``,
    so ``quoteIds`` is left absent (an empty list would be encoded as a
    present-but-empty vector, which the engine rejects as a length mismatch).
    """

    if not isinstance(raw, Mapping):
        raise VolSurfaceTranslationError(
            f"{spec_name} surface is missing the required "
            f"``{field}`` grid (``{{n_rows, n_cols, values}}``).",
            details=[{"vol_surface": resolved_vol_surface_id(vol_surface), "missing_field": field}],
        )
    values_raw = raw.get("values")
    if not isinstance(values_raw, list) or not values_raw:
        raise VolSurfaceTranslationError(
            f"{spec_name} ``{field}.values`` is empty.",
            details=[{"vol_surface": resolved_vol_surface_id(vol_surface), "field": field}],
        )
    _reject_unresolved_quote_cells(raw, vol_surface=vol_surface, spec_name=spec_name, field=field)
    values = [_float(v, 0.0, f"{field}.values[{i}]") for i, v in enumerate(values_raw)]
    n_rows = _int(_body_value(raw, "n_rows", "nRows"), 0, f"{field}.n_rows")
    n_cols = _int(_body_value(raw, "n_cols", "nCols"), 0, f"{field}.n_cols")
    if n_rows * n_cols != len(values):
        raise VolSurfaceTranslationError(
            f"{spec_name} ``{field}`` grid is {n_rows}x{n_cols} "
            f"({n_rows * n_cols} cells) but carries {len(values)} values.",
            details=[{"vol_surface": resolved_vol_surface_id(vol_surface), "field": field}],
        )
    matrix = QuoteMatrix2DT()
    matrix.nRows = n_rows
    matrix.nCols = n_cols
    matrix.values = values
    matrix.quoteIds = None
    return matrix


def _translate_swaption_atm_matrix(
    vol_surface: ResolvedVolSurfaceLike,
    payload: Mapping[str, Any],
    *,
    default_reference_date: str,
) -> SwaptionVolAtmMatrixSpecT:
    """Translate a ``SwaptionVolAtmMatrixSpec`` surface (expiry x tenor ATM matrix).

    The concrete spec sits under the inner ``payload`` envelope:
    ``{base, expiries:[{n,unit}], tenors:[{n,unit}], vols:{n_rows,n_cols,values}}``.
    The grid values are inline (already-resolved) so no quote resolution is
    needed; the ``base`` supplies the conventions + volatility type + shape.
    """

    inner = _swaption_inner(payload)
    base_raw = inner.get("base")
    if not isinstance(base_raw, Mapping):
        raise VolSurfaceTranslationError(
            "SwaptionVolAtmMatrixSpec surface is missing the required ``base`` "
            "envelope (conventions + volatility type).",
            details=[
                {"vol_surface": resolved_vol_surface_id(vol_surface), "missing_field": "base"}
            ],
        )

    base = _swaption_vol_base(
        base_raw,
        default_reference_date=default_reference_date,
        default_shape=VolSurfaceShape.AtmMatrix2D,
    )
    # A matrix carries its vols in the grid; an optional inline ``constant_vol``
    # on the base is harmless (the engine reads the grid for AtmMatrix2D) but is
    # forwarded for fidelity if present. It is NOT required here (unlike the
    # constant path).
    for key in _VOL_VALUE_KEYS:
        candidate = base_raw.get(key)
        if not isinstance(candidate, bool) and isinstance(candidate, (int, float)):
            base.constantVol = float(candidate)
            break

    expiries = _matrix_periods(inner.get("expiries"), field="expiries", vol_surface=vol_surface)
    tenors = _matrix_periods(inner.get("tenors"), field="tenors", vol_surface=vol_surface)
    vols = _quote_matrix_2d(inner.get("vols"), vol_surface=vol_surface)
    if vols.nRows != len(expiries) or vols.nCols != len(tenors):
        raise VolSurfaceTranslationError(
            f"SwaptionVolAtmMatrixSpec grid {vols.nRows}x{vols.nCols} does not "
            f"match the {len(expiries)} expiries x {len(tenors)} tenors axes.",
            details=[{"vol_surface": resolved_vol_surface_id(vol_surface)}],
        )

    matrix = SwaptionVolAtmMatrixSpecT()
    matrix.base = base
    matrix.expiries = expiries
    matrix.tenors = tenors
    matrix.vols = vols
    return matrix


def _sabr_strikes(
    raw: object,
    *,
    vol_surface: ResolvedVolSurfaceLike,
    spec_name: str = _SWAPTION_SABR_CALIBRATE_PAYLOAD_TYPE,
) -> list[float]:
    """Translate the SABR strike-spread axis (``[double]``, rate units).

    Strikes are SPREADS from the per-node ATM forward (e.g. ``-0.02`` = -200bp);
    the same vector applies at every (expiry, tenor) node. Ordering/finiteness
    rules beyond non-emptiness are enforced engine-side (strictly-increasing,
    finite) — the translator only rejects a missing/empty/non-numeric axis.
    """

    if not isinstance(raw, list) or not raw:
        raise VolSurfaceTranslationError(
            f"{spec_name} surface is missing the required ``strikes`` axis.",
            details=[
                {"vol_surface": resolved_vol_surface_id(vol_surface), "missing_field": "strikes"}
            ],
        )
    strikes: list[float] = []
    for item in raw:
        if isinstance(item, bool) or not isinstance(item, (int, float)):
            raise VolSurfaceTranslationError(
                f"{spec_name} ``strikes`` axis entry is not a number.",
                details=[{"vol_surface": resolved_vol_surface_id(vol_surface), "field": "strikes"}],
            )
        strikes.append(float(item))
    return strikes


def _quote_tensor_3d(
    raw: object,
    *,
    n_expiries: int,
    n_tenors: int,
    n_strikes: int,
    vol_surface: ResolvedVolSurfaceLike,
    spec_name: str = _SWAPTION_SABR_CALIBRATE_PAYLOAD_TYPE,
) -> QuoteTensor3DT:
    """Translate a ``{n_1, n_2, n_3, values}`` cube into a ``QuoteTensor3D``.

    Row-major ``n_expiries * n_tenors * n_strikes`` inline market vols. Mirrors
    :func:`_quote_matrix_2d`: inline values only — the engine
    never sees a ``quote_id``, so ``quoteIds`` is left absent. Declared dims (if
    present) must agree with the axes; the flat ``values`` length must equal the
    axes product.
    """

    if not isinstance(raw, Mapping):
        raise VolSurfaceTranslationError(
            f"{spec_name} surface is missing the required "
            "``vols`` tensor (``{n_1, n_2, n_3, values}``).",
            details=[
                {"vol_surface": resolved_vol_surface_id(vol_surface), "missing_field": "vols"}
            ],
        )
    values_raw = raw.get("values")
    if not isinstance(values_raw, list) or not values_raw:
        raise VolSurfaceTranslationError(
            f"{spec_name} ``vols.values`` is empty.",
            details=[{"vol_surface": resolved_vol_surface_id(vol_surface)}],
        )
    _reject_unresolved_quote_cells(raw, vol_surface=vol_surface, spec_name=spec_name, field="vols")
    values = [_float(v, 0.0, f"vols.values[{i}]") for i, v in enumerate(values_raw)]

    def _declared(*keys: str) -> int | None:
        for key in keys:
            if raw.get(key) is not None:
                return _int(raw.get(key), 0, f"vols.{key}")
        return None

    declared = (_declared("n_1", "n1"), _declared("n_2", "n2"), _declared("n_3", "n3"))
    axes = (n_expiries, n_tenors, n_strikes)
    for dim_declared, dim_axis, label in zip(declared, axes, ("n_1", "n_2", "n_3"), strict=True):
        if dim_declared is not None and dim_declared != dim_axis:
            raise VolSurfaceTranslationError(
                f"{spec_name} ``vols.{label}`` is {dim_declared} but the "
                f"axes declare {n_expiries} expiries x {n_tenors} tenors x "
                f"{n_strikes} strikes.",
                details=[{"vol_surface": resolved_vol_surface_id(vol_surface)}],
            )
    expected = n_expiries * n_tenors * n_strikes
    if len(values) != expected:
        raise VolSurfaceTranslationError(
            f"{spec_name} ``vols`` tensor must carry "
            f"{n_expiries}x{n_tenors}x{n_strikes} = {expected} row-major values "
            f"but carries {len(values)}.",
            details=[{"vol_surface": resolved_vol_surface_id(vol_surface)}],
        )

    tensor = QuoteTensor3DT()
    tensor.n1 = n_expiries
    tensor.n2 = n_tenors
    tensor.n3 = n_strikes
    tensor.values = values
    tensor.quoteIds = None
    return tensor


def _translate_swaption_sabr_calibrate(
    vol_surface: ResolvedVolSurfaceLike,
    payload: Mapping[str, Any],
    *,
    default_reference_date: str,
) -> SwaptionSabrCalibrateSpecT:
    """Translate a ``SwaptionSabrCalibrateSpec`` surface (SABR smile calibration).

    The concrete spec sits under the inner ``payload`` envelope:
    ``{base, expiries:[{n,unit}], tenors:[{n,unit}], strikes:[double],
    vols:{n_1,n_2,n_3,values}, beta_fixed, beta_value, vega_weighted_smile_fit}``.
    The vols are inline (already-resolved) absolute market vols, row-major
    nExp*nTen*nStrikes; strikes are spreads from the per-node ATM forward.
    ``weights`` is a v1 parse-time rejection engine-side (per-strike weights are
    not exposed by QuantLib 1.41's calibrator) — the translator rejects it here
    with a typed 422 and never emits the field.
    """

    inner = _swaption_inner(payload)
    base_raw = inner.get("base")
    if not isinstance(base_raw, Mapping):
        raise VolSurfaceTranslationError(
            "SwaptionSabrCalibrateSpec surface is missing the required ``base`` "
            "envelope (conventions + volatility type).",
            details=[
                {"vol_surface": resolved_vol_surface_id(vol_surface), "missing_field": "base"}
            ],
        )

    weights_raw = inner.get("weights")
    if isinstance(weights_raw, Mapping) and weights_raw.get("values"):
        raise VolSurfaceTranslationError(
            "SwaptionSabrCalibrateSpec ``weights`` are not supported in v1 — "
            "per-strike weights are not exposed by the engine's calibrator; "
            "use ``vega_weighted_smile_fit`` instead.",
            details=[{"vol_surface": resolved_vol_surface_id(vol_surface), "field": "weights"}],
        )

    base = _swaption_vol_base(
        base_raw,
        default_reference_date=default_reference_date,
        default_shape=VolSurfaceShape.SabrCalibrate,
    )

    expiries = _matrix_periods(
        inner.get("expiries"),
        field="expiries",
        vol_surface=vol_surface,
        spec_name=_SWAPTION_SABR_CALIBRATE_PAYLOAD_TYPE,
    )
    tenors = _matrix_periods(
        inner.get("tenors"),
        field="tenors",
        vol_surface=vol_surface,
        spec_name=_SWAPTION_SABR_CALIBRATE_PAYLOAD_TYPE,
    )
    strikes = _sabr_strikes(inner.get("strikes"), vol_surface=vol_surface)
    vols = _quote_tensor_3d(
        inner.get("vols"),
        n_expiries=len(expiries),
        n_tenors=len(tenors),
        n_strikes=len(strikes),
        vol_surface=vol_surface,
    )

    beta_fixed_raw = inner.get("beta_fixed", inner.get("betaFixed"))
    vega_weighted_raw = inner.get("vega_weighted_smile_fit", inner.get("vegaWeightedSmileFit"))
    beta_value_raw = inner.get("beta_value", inner.get("betaValue"))

    spec = SwaptionSabrCalibrateSpecT()
    spec.base = base
    spec.expiries = expiries
    spec.tenors = tenors
    spec.strikes = strikes
    spec.vols = vols
    spec.betaFixed = _bool(beta_fixed_raw, True, "beta_fixed")
    spec.betaValue = _float(beta_value_raw, 0.5, "beta_value")
    spec.vegaWeightedSmileFit = _bool(vega_weighted_raw, False, "vega_weighted_smile_fit")
    # Never emit ``weights`` (engine v1 parse-time rejection; see above).
    spec.weights = None
    return spec


def _require_swaption_base(
    vol_surface: ResolvedVolSurfaceLike,
    inner: Mapping[str, Any],
    *,
    spec_name: str,
) -> Mapping[str, Any]:
    base_raw = inner.get("base")
    if not isinstance(base_raw, Mapping):
        raise VolSurfaceTranslationError(
            f"{spec_name} surface is missing the required ``base`` "
            "envelope (conventions + volatility type).",
            details=[
                {"vol_surface": resolved_vol_surface_id(vol_surface), "missing_field": "base"}
            ],
        )
    return base_raw


def _strict_enum(
    enum_cls: type,
    value: object,
    default: int,
    *,
    field: str,
    spec_name: str,
    vol_surface: ResolvedVolSurfaceLike,
) -> int:
    """Like :func:`_enum` but an unrecognised member NAME is a typed 422.

    Absent → ``default`` (the engine schema default). A misspelt strike kind or
    interpolator would otherwise silently select the default and change the
    surface the engine builds.
    """

    if value is None:
        return default
    if isinstance(value, str) and isinstance(getattr(enum_cls, value, None), int):
        return int(getattr(enum_cls, value))
    if isinstance(value, int) and not isinstance(value, bool):
        return value
    raise VolSurfaceTranslationError(
        f"{spec_name} ``{field}`` value {value!r} is not a known {enum_cls.__name__} member.",
        details=[{"vol_surface": resolved_vol_surface_id(vol_surface), "field": field}],
    )


def _translate_swaption_smile_cube(
    vol_surface: ResolvedVolSurfaceLike,
    payload: Mapping[str, Any],
    *,
    default_reference_date: str,
) -> SwaptionVolSmileCubeSpecT:
    """Translate a ``SwaptionVolSmileCubeSpec`` surface (expiry x tenor x strike cube).

    Spec (nested under the inner ``payload`` or flat):
    ``{base, expiries:[{n,unit}], tenors:[{n,unit}], strikes:[double],
    strike_kind: Absolute|SpreadFromATM, vols:{n_1,n_2,n_3,values},
    atm_forwards?:{n_rows,n_cols,values}, allow_external_atm?,
    expiry_interpolator?, tenor_interpolator?, strike_interpolator?}``.
    ``vols`` is row-major nExp*nTen*nStrikes. ``strike_kind`` defaults to the
    engine schema default (``Absolute``). ``atm_forwards`` is forwarded only
    when present (the engine computes the ATM forwards from the curves
    otherwise); the engine requires ``allow_external_atm`` to use them.
    """

    spec_name = _SWAPTION_SMILE_CUBE_PAYLOAD_TYPE
    inner = _swaption_inner(payload)
    base_raw = _require_swaption_base(vol_surface, inner, spec_name=spec_name)
    base = _swaption_vol_base(
        base_raw,
        default_reference_date=default_reference_date,
        default_shape=VolSurfaceShape.SmileCube3D,
    )
    base.shape = VolSurfaceShape.SmileCube3D

    expiries = _matrix_periods(
        inner.get("expiries"), field="expiries", vol_surface=vol_surface, spec_name=spec_name
    )
    tenors = _matrix_periods(
        inner.get("tenors"), field="tenors", vol_surface=vol_surface, spec_name=spec_name
    )
    strikes = _sabr_strikes(inner.get("strikes"), vol_surface=vol_surface, spec_name=spec_name)
    vols = _quote_tensor_3d(
        inner.get("vols"),
        n_expiries=len(expiries),
        n_tenors=len(tenors),
        n_strikes=len(strikes),
        vol_surface=vol_surface,
        spec_name=spec_name,
    )

    spec = SwaptionVolSmileCubeSpecT()
    spec.base = base
    spec.expiries = expiries
    spec.tenors = tenors
    spec.strikes = strikes
    spec.vols = vols

    def _opt(*keys: str) -> object:
        for key in keys:
            if inner.get(key) is not None:
                return inner.get(key)
        return None

    spec.strikeKind = _strict_enum(
        SwaptionStrikeKind,
        _opt("strike_kind", "strikeKind"),
        SwaptionStrikeKind.Absolute,
        field="strike_kind",
        spec_name=spec_name,
        vol_surface=vol_surface,
    )
    for attr, keys in (
        ("expiryInterpolator", ("expiry_interpolator", "expiryInterpolator")),
        ("tenorInterpolator", ("tenor_interpolator", "tenorInterpolator")),
        ("strikeInterpolator", ("strike_interpolator", "strikeInterpolator")),
    ):
        setattr(
            spec,
            attr,
            _strict_enum(
                Interpolator,
                _opt(*keys),
                Interpolator.Linear,
                field=keys[0],
                spec_name=spec_name,
                vol_surface=vol_surface,
            ),
        )
    allow_external = _opt("allow_external_atm", "allowExternalAtm")
    spec.allowExternalAtm = allow_external if isinstance(allow_external, bool) else False
    atm_raw = _opt("atm_forwards", "atmForwards")
    if atm_raw is not None:
        atm = _quote_matrix_2d(
            atm_raw, vol_surface=vol_surface, spec_name=spec_name, field="atm_forwards"
        )
        if atm.nRows != len(expiries) or atm.nCols != len(tenors):
            raise VolSurfaceTranslationError(
                f"{spec_name} ``atm_forwards`` grid {atm.nRows}x{atm.nCols} does not "
                f"match the {len(expiries)} expiries x {len(tenors)} tenors axes.",
                details=[{"vol_surface": resolved_vol_surface_id(vol_surface)}],
            )
        spec.atmForwards = atm
    else:
        spec.atmForwards = None
    return spec


def _translate_swaption_sabr_params(
    vol_surface: ResolvedVolSurfaceLike,
    payload: Mapping[str, Any],
    *,
    default_reference_date: str,
) -> SwaptionSabrParamsSpecT:
    """Translate a ``SwaptionSabrParamsSpec`` surface (SABR parameters per node).

    Spec (nested or flat, the portal's ``buildSabrParamsInner``):
    ``{base, expiries, tenors, alpha, beta, rho, nu}`` where each parameter is
    an ``{n_rows, n_cols, values}`` grid shaped expiries x tenors. Inline
    values only (the portal resolves quote cells before sending).
    """

    spec_name = _SWAPTION_SABR_PARAMS_PAYLOAD_TYPE
    inner = _swaption_inner(payload)
    base_raw = _require_swaption_base(vol_surface, inner, spec_name=spec_name)
    base = _swaption_vol_base(
        base_raw,
        default_reference_date=default_reference_date,
        default_shape=VolSurfaceShape.SabrParams,
    )
    base.shape = VolSurfaceShape.SabrParams

    expiries = _matrix_periods(
        inner.get("expiries"), field="expiries", vol_surface=vol_surface, spec_name=spec_name
    )
    tenors = _matrix_periods(
        inner.get("tenors"), field="tenors", vol_surface=vol_surface, spec_name=spec_name
    )
    grids: dict[str, QuoteMatrix2DT] = {}
    for name in ("alpha", "beta", "rho", "nu"):
        grid = _quote_matrix_2d(
            inner.get(name), vol_surface=vol_surface, spec_name=spec_name, field=name
        )
        if grid.nRows != len(expiries) or grid.nCols != len(tenors):
            raise VolSurfaceTranslationError(
                f"{spec_name} ``{name}`` grid {grid.nRows}x{grid.nCols} does not "
                f"match the {len(expiries)} expiries x {len(tenors)} tenors axes.",
                details=[{"vol_surface": resolved_vol_surface_id(vol_surface), "field": name}],
            )
        grids[name] = grid

    spec = SwaptionSabrParamsSpecT()
    spec.base = base
    spec.expiries = expiries
    spec.tenors = tenors
    spec.alpha = grids["alpha"]
    spec.beta = grids["beta"]
    spec.rho = grids["rho"]
    spec.nu = grids["nu"]
    return spec


def _swaption_payload_type(vol_surface: ResolvedVolSurfaceLike, payload: Mapping[str, Any]) -> str:
    """Decide which swaption spec a surface body is; never guess silently.

    An explicit ``payload_type`` wins; otherwise ``base.shape`` (flat body);
    a body with neither is the legacy constant-vol shape. An unknown
    ``payload_type`` or ``shape`` is a typed 422, never a constant-vol price.
    """

    explicit = _first_str(payload, _PAYLOAD_TYPE_KEYS)
    if explicit is not None:
        if explicit in _SWAPTION_PAYLOAD_TYPE_BY_SHAPE.values():
            return explicit
        raise VolSurfaceTranslationError(
            f"Swaption vol surface ``payload_type`` {explicit!r} is not supported; "
            f"expected one of {sorted(_SWAPTION_PAYLOAD_TYPE_BY_SHAPE.values())}.",
            details=[
                {"vol_surface": resolved_vol_surface_id(vol_surface), "field": "payload_type"}
            ],
        )
    base_raw = _swaption_base_raw(payload)
    shape = base_raw.get("shape") if base_raw is not None else None
    if shape is None:
        inner = _swaption_inner(payload)
        grid_keys = sorted(k for k in ("vols", "expiries", "tenors", "strikes") if k in inner)
        if grid_keys:
            raise VolSurfaceTranslationError(
                f"Swaption vol surface carries a grid ({', '.join(grid_keys)}) but no "
                "``payload_type`` or ``base.shape``: it would be priced as a constant vol. "
                "State the shape (e.g. payload_type SwaptionVolAtmMatrixSpec).",
                details=[
                    {"vol_surface": resolved_vol_surface_id(vol_surface), "field": "payload_type"}
                ],
            )
        return _SWAPTION_CONSTANT_PAYLOAD_TYPE
    if isinstance(shape, str) and shape in _SWAPTION_PAYLOAD_TYPE_BY_SHAPE:
        return _SWAPTION_PAYLOAD_TYPE_BY_SHAPE[shape]
    raise VolSurfaceTranslationError(
        f"Swaption vol surface ``base.shape`` {shape!r} is not supported; "
        f"expected one of {sorted(_SWAPTION_PAYLOAD_TYPE_BY_SHAPE)}.",
        details=[{"vol_surface": resolved_vol_surface_id(vol_surface), "field": "base.shape"}],
    )


def _translate_swaption_constant(
    vol_surface: ResolvedVolSurfaceLike,
    payload: Mapping[str, Any],
    quote_map: Mapping[str, float],
    *,
    default_reference_date: str,
    missing_quotes: list[str],
) -> SwaptionVolConstantSpecT:
    """Translate a constant-vol swaption surface → ``SwaptionVolConstantSpec``.

    The ``base`` may be top-level (legacy) or nested under the inner payload
    (portal wire); either way the constant vol value source is required.
    """

    base_raw = _swaption_base_raw(payload)
    if base_raw is None:
        raise VolSurfaceTranslationError(
            "SwaptionVolSpec surface is missing the required ``base`` envelope "
            "(constant-vol value source).",
            details=[
                {
                    "vol_surface": resolved_vol_surface_id(vol_surface),
                    "missing_field": "base",
                }
            ],
        )
    base = _swaption_vol_base(
        base_raw,
        default_reference_date=default_reference_date,
        default_shape=VolSurfaceShape.Constant,
    )
    _apply_vol_value(vol_surface, base, base_raw, quote_map, missing_quotes)
    constant_spec = SwaptionVolConstantSpecT()
    constant_spec.base = base
    return constant_spec


def _translate_swaption_vol_surface(
    vol_surface: ResolvedVolSurfaceLike,
    quote_map: Mapping[str, float],
    *,
    default_reference_date: str,
    missing_quotes: list[str],
) -> VolSurfaceSpecT:
    """Translate a resolved ``SwaptionVolSpec`` surface → ``VolSurfaceSpec``.

    Dispatches on the surface ``payload_type``:

    * ``SwaptionVolAtmMatrixSpec`` → the ATM expiry x tenor vol matrix so a
      real term-structured surface reaches the engine (was a hard 422 before).
    * ``SwaptionSabrCalibrateSpec`` → the SABR smile-calibration cube
      (expiry x tenor x strike-spread market vols + beta policy).
    * ``SwaptionVolSmileCubeSpec`` → the expiry x tenor x strike smile cube.
    * ``SwaptionSabrParamsSpec`` → per-node SABR parameters.
    * ``SwaptionVolConstantSpec`` / no discriminator and no ``base.shape`` →
      the constant-vol path, unchanged.

    Without an explicit ``payload_type`` the flat body's ``base.shape`` picks
    the spec. An unknown discriminator is a typed 422
    (:class:`VolSurfaceTranslationError`), never a silent constant vol.
    """

    payload = vol_surface.payload or {}
    payload_type = _swaption_payload_type(vol_surface, payload)

    swaption_vol = SwaptionVolSpecT()
    swaption_vol.swapIndexId = _first_str(payload, _SWAP_INDEX_KEYS) or DEFAULT_SWAP_INDEX_ID
    if payload_type == _SWAPTION_MATRIX_PAYLOAD_TYPE:
        swaption_vol.payloadType = SwaptionVolPayload.SwaptionVolAtmMatrixSpec
        swaption_vol.payload = _translate_swaption_atm_matrix(
            vol_surface, payload, default_reference_date=default_reference_date
        )
    elif payload_type == _SWAPTION_SABR_CALIBRATE_PAYLOAD_TYPE:
        swaption_vol.payloadType = SwaptionVolPayload.SwaptionSabrCalibrateSpec
        swaption_vol.payload = _translate_swaption_sabr_calibrate(
            vol_surface, payload, default_reference_date=default_reference_date
        )
    elif payload_type == _SWAPTION_SMILE_CUBE_PAYLOAD_TYPE:
        swaption_vol.payloadType = SwaptionVolPayload.SwaptionVolSmileCubeSpec
        swaption_vol.payload = _translate_swaption_smile_cube(
            vol_surface, payload, default_reference_date=default_reference_date
        )
    elif payload_type == _SWAPTION_SABR_PARAMS_PAYLOAD_TYPE:
        swaption_vol.payloadType = SwaptionVolPayload.SwaptionSabrParamsSpec
        swaption_vol.payload = _translate_swaption_sabr_params(
            vol_surface, payload, default_reference_date=default_reference_date
        )
    else:
        swaption_vol.payloadType = SwaptionVolPayload.SwaptionVolConstantSpec
        swaption_vol.payload = _translate_swaption_constant(
            vol_surface,
            payload,
            quote_map,
            default_reference_date=default_reference_date,
            missing_quotes=missing_quotes,
        )

    spec = VolSurfaceSpecT()
    spec.id = resolved_vol_surface_id(vol_surface)
    spec.payloadType = VolPayload.SwaptionVolSpec
    spec.payload = swaption_vol
    return spec


def _apply_black_vol_value(
    vol_surface: ResolvedVolSurfaceLike,
    base: BlackVolBaseSpecT,
    base_raw: Mapping[str, Any],
    quote_map: Mapping[str, float],
    missing_quotes: list[str],
) -> None:
    """Write the surface's constant vol into ``base.constantVol``; drop ``quote_id``.

    The equity-side analogue of :func:`_apply_vol_value`: the FB
    :class:`BlackVolBaseSpec` carries a native ``quoteId`` field, but per
    the engine must never see one — so we only ever set
    ``constantVol`` and leave ``quoteId`` unset. An unresolved ``quote_id`` is
    appended to ``missing_quotes`` (batched into one 422 by the caller); a base
    with no value source at all is a surface-translation error.
    """

    quote_id = _first_str(base_raw, _QUOTE_KEYS)
    if quote_id is not None:
        if quote_id in quote_map:
            base.constantVol = float(quote_map[quote_id])
        else:
            missing_quotes.append(quote_id)
        return

    for key in _VOL_VALUE_KEYS:
        candidate = base_raw.get(key)
        if not isinstance(candidate, bool) and isinstance(candidate, (int, float)):
            base.constantVol = float(candidate)
            return

    raise VolSurfaceTranslationError(
        "BlackVolSpec base has neither a ``quote_id`` nor an inline ``constant_vol`` value.",
        details=[{"vol_surface": resolved_vol_surface_id(vol_surface)}],
    )


_BLACK_GRID_SHAPES: Final[frozenset[str]] = frozenset({"AtmMatrix2D", "SmileCube3D"})
"""``BlackVolSpec`` shapes whose payload is the engine's own (term vols / grid)."""

ENGINE_PAYLOAD_PLATFORM_KEYS: Final[frozenset[str]] = frozenset({"provenance"})
"""Keys the platform adds to a stored engine payload (never sent to the engine)."""


def translate_engine_black_payload(
    vol_surface: ResolvedVolSurfaceLike, kind: str, *, as_of: str | None = None
) -> VolSurfaceSpecT:
    """An equity vol payload stored in the ENGINE's shape → ``VolSurfaceSpec``.

    ``SviVolSpec`` / ``SsviVolSpec`` slices and the ``BlackVolSpec`` term /
    grid shapes (what ``/calibrate-vol-surface`` returns, or a vendor grid)
    are sent exactly as stored, minus the platform's ``provenance``: the
    converter keeps presence, so a field the engine did not return stays
    absent (an SVI base must not carry ``shape``). Grid cells linked to market
    data were resolved before this point (``_resolve_linked_vol_cells``); a
    base ``quote_id`` is only meaningful on a Constant vol and is refused here
    (the engine never sees a quote id). A payload that does not fit the engine
    schema is a :class:`VolSurfaceTranslationError` naming the JSON path.
    """

    surface_id = resolved_vol_surface_id(vol_surface)
    payload = {
        k: v
        for k, v in (vol_surface.payload or {}).items()
        if k not in ENGINE_PAYLOAD_PLATFORM_KEYS
    }
    base = payload.get("base")
    if as_of is not None and isinstance(base, Mapping):
        stored = base.get("reference_date")
        if isinstance(stored, str) and stored and stored != as_of:
            raise AsOfMismatchError(
                entity=str(vol_surface.name),
                kind="Vol surface",
                reference_date=stored,
                as_of=as_of,
            )
    if isinstance(base, Mapping) and _first_str(base, _QUOTE_KEYS) is not None:
        raise VolSurfaceTranslationError(
            f"{kind} surface {surface_id!r}: ``base.quote_id`` is only read on a Constant "
            "vol; this payload carries its vols in the grid / slices.",
            details=[{"vol_surface": surface_id, "field": "base.quote_id"}],
        )
    try:
        spec = fb_json.from_json(
            "VolSurfaceSpec", {"id": surface_id, "payload_type": kind, "payload": payload}
        )
    except fb_json.FbJsonError as exc:
        raise VolSurfaceTranslationError(
            f"{kind} surface {surface_id!r} does not fit the engine schema at "
            f"{exc.path}: {exc.message}",
            details=[{"vol_surface": surface_id, "field": exc.path}],
        ) from exc
    result: VolSurfaceSpecT = spec
    return result


def _translate_black_vol_surface(
    vol_surface: ResolvedVolSurfaceLike,
    quote_map: Mapping[str, float],
    *,
    default_reference_date: str,
    missing_quotes: list[str],
) -> VolSurfaceSpecT:
    """Translate a resolved equity ``BlackVolSpec`` surface → ``VolSurfaceSpec``.

    Two paths:

    * **constant** (``base.shape`` absent / ``Constant``): the value source is
      read off ``payload.base`` (``constant_vol`` or a ``quote_id`` resolved
      from MD) and the shape is pinned to :attr:`VolSurfaceShape.Constant`;
    * **term / grid** (``AtmMatrix2D`` / ``SmileCube3D``): the payload is the
      engine's own and goes through :func:`translate_engine_black_payload`
      (grid cells linked to MD already substituted).

    Any other shape (``SurfaceFromPrices``, ``SabrParams`` ...) is a typed 422
    (:class:`VolSurfaceTranslationError`), never a silent constant.
    """

    payload = vol_surface.payload or {}
    base_raw = payload.get("base")
    if not isinstance(base_raw, Mapping):
        raise VolSurfaceTranslationError(
            "BlackVolSpec surface is missing the required ``base`` envelope "
            "(constant-vol value source).",
            details=[
                {
                    "vol_surface": resolved_vol_surface_id(vol_surface),
                    "missing_field": "base",
                }
            ],
        )

    shape_raw = base_raw.get("shape")
    if shape_raw in _BLACK_GRID_SHAPES:
        return translate_engine_black_payload(
            vol_surface, "BlackVolSpec", as_of=default_reference_date
        )
    shape_is_constant = shape_raw in (None, "Constant") or (
        isinstance(shape_raw, int)
        and not isinstance(shape_raw, bool)
        and shape_raw == VolSurfaceShape.Constant
    )
    if not shape_is_constant:
        raise VolSurfaceTranslationError(
            f"BlackVolSpec surface shape {shape_raw!r} is not supported for pricing: "
            "a Constant vol, a term structure (AtmMatrix2D) or a strike x expiry grid "
            "(SmileCube3D) translates; SurfaceFromPrices is replaced by calibration "
            "from option quotes (POST /v1/calibrate-vol-surface).",
            details=[
                {
                    "vol_surface": resolved_vol_surface_id(vol_surface),
                    "field": "base.shape",
                    "shape": shape_raw,
                }
            ],
        )
    for rich_key in ("payload_type", "payloadType"):
        rich = payload.get(rich_key)
        if rich is not None and rich != "BlackVolSpec":
            raise VolSurfaceTranslationError(
                f"BlackVolSpec surface ``{rich_key}`` {rich!r} is not supported for "
                "pricing yet: only a Constant surface translates.",
                details=[{"vol_surface": resolved_vol_surface_id(vol_surface), "field": rich_key}],
            )

    base = BlackVolBaseSpecT()
    # A constant vol has no dated content: anchored at the pricing date.
    base.referenceDate = default_reference_date
    base.calendar = _enum(Calendar, base_raw.get("calendar"), Calendar.TARGET, "calendar")
    base.businessDayConvention = _enum(
        BusinessDayConvention,
        base_raw.get("business_day_convention"),
        BusinessDayConvention.ModifiedFollowing,
        "business_day_convention",
    )
    base.dayCounter = _enum(
        DayCounter, base_raw.get("day_counter"), DayCounter.Actual365Fixed, "day_counter"
    )
    # base-value path — the engine reads the constant vol off the base.
    base.shape = VolSurfaceShape.Constant
    _apply_black_vol_value(vol_surface, base, base_raw, quote_map, missing_quotes)

    black_vol = BlackVolSpecT()
    black_vol.base = base

    spec = VolSurfaceSpecT()
    spec.id = resolved_vol_surface_id(vol_surface)
    spec.payloadType = VolPayload.BlackVolSpec
    spec.payload = black_vol
    return spec


@dataclass(frozen=True, slots=True)
class _KnownSwapIndex:
    """Conventions of a swap index a swaption vol surface references by id."""

    fixed_frequency: int
    fixed_day_counter: int
    float_tenor_months: int
    calendar: int


_KNOWN_SWAP_INDICES: Final[dict[str, _KnownSwapIndex]] = {
    # EUR swap-rate conventions (ISDA EUR annual 30/360 vs Euribor), TARGET.
    "EUR_SWAP_6M": _KnownSwapIndex(
        fixed_frequency=Frequency.Annual,
        fixed_day_counter=DayCounter.Thirty360,
        float_tenor_months=6,
        calendar=Calendar.TARGET,
    ),
    "EUR_SWAP_3M": _KnownSwapIndex(
        fixed_frequency=Frequency.Annual,
        fixed_day_counter=DayCounter.Thirty360,
        float_tenor_months=3,
        calendar=Calendar.TARGET,
    ),
}
"""Swap indices the translator can register for a swaption smile cube / SABR
surface. The engine needs ``rates.swapIndices`` to carry the surface's
``swap_index_id`` for these payloads (it computes the per-node ATM forwards on
that index); a constant / ATM-matrix surface prices without one. Conventions
match the vol-tools route defaults (``api/vol_tools.py`` ``_build_swap_index``)."""

_SWAPTION_PAYLOADS_NEEDING_SWAP_INDEX: Final[frozenset[int]] = frozenset(
    {
        SwaptionVolPayload.SwaptionVolSmileCubeSpec,
        SwaptionVolPayload.SwaptionSabrParamsSpec,
        SwaptionVolPayload.SwaptionSabrCalibrateSpec,
    }
)


def _build_known_swap_index(
    swap_index_id: str, known: _KnownSwapIndex, *, float_index_id: str, overnight: bool
) -> SwapIndexDefT:
    fixed_leg = SwapIndexFixedLegSpecT()
    fixed_leg.fixedFrequency = known.fixed_frequency
    fixed_leg.fixedDayCounter = known.fixed_day_counter
    fixed_leg.fixedCalendar = known.calendar
    fixed_leg.fixedBdc = BusinessDayConvention.ModifiedFollowing
    fixed_leg.fixedTermBdc = BusinessDayConvention.ModifiedFollowing
    fixed_leg.fixedDateRule = DateGenerationRule.Forward
    fixed_leg.fixedEom = False

    float_leg = SwapIndexFloatLegSpecT()
    float_leg.floatTenor = make_period(known.float_tenor_months, TimeUnit.Months)
    float_leg.floatCalendar = known.calendar
    float_leg.floatBdc = BusinessDayConvention.ModifiedFollowing
    float_leg.floatTermBdc = BusinessDayConvention.ModifiedFollowing
    float_leg.floatDateRule = DateGenerationRule.Forward
    float_leg.floatEom = False

    spec = SwapIndexDefT()
    spec.id = swap_index_id
    spec.kind = SwapIndexKind.OisSwapIndex if overnight else SwapIndexKind.IborSwapIndex
    spec.spotDays = 2
    spec.calendar = known.calendar
    spec.businessDayConvention = BusinessDayConvention.ModifiedFollowing
    spec.endOfMonth = False
    spec.fixedLeg = fixed_leg
    spec.floatIndexId = float_index_id
    spec.floatLeg = float_leg
    return spec


_CATALOG_SWAP_INDEX_FLOAT: Final[dict[str, str]] = {
    "EUR_SWAP_6M": "EURIBOR_6M",
    "EUR_SWAP_3M": "EURIBOR_3M",
}


def _register_swap_index_float_indices(
    rates: RatesMarketDataT, swap_indices: Sequence[SwapIndexDefT]
) -> None:
    """Register the catalog float index of every swap index that needs one."""

    registered = {str(idx.id) for idx in rates.indices or []}
    for swap_index in swap_indices:
        float_id = str(swap_index.floatIndexId)
        if float_id in registered:
            continue
        known = _KNOWN_IBOR_INDICES.get(float_id)
        if known is not None:
            rates.indices = [*(rates.indices or []), _build_known_ibor_index(float_id, known)]
            registered.add(float_id)


_SwapIndexRefError = type[VolSurfaceTranslationError] | type[ModelTranslationError]


def _referenced_swap_indices(
    vol_specs: Sequence[VolSurfaceSpecT], model_specs: Sequence[ModelSpecT]
) -> list[tuple[str, _SwapIndexRefError, dict[str, str]]]:
    """``(swap_index_id, error class, detail)`` of every swap index a spec references.

    Surfaces first (smile cube / SABR payloads), then Hull-White models
    calibrated in the request (``hw_calibration.swap_index_id``, the basket's
    swap index): the engine resolves both from ``rates.swapIndices``.
    """

    out: list[tuple[str, _SwapIndexRefError, dict[str, str]]] = []
    for spec in vol_specs:
        if spec.payloadType != VolPayload.SwaptionVolSpec:
            continue
        swaption_vol = spec.payload
        if swaption_vol.payloadType not in _SWAPTION_PAYLOADS_NEEDING_SWAP_INDEX:
            continue
        raw_id = swaption_vol.swapIndexId
        swap_index_id = raw_id.decode() if isinstance(raw_id, bytes) else str(raw_id)
        out.append(
            (
                swap_index_id,
                VolSurfaceTranslationError,
                {"vol_surface": str(spec.id), "field": "swap_index_id"},
            )
        )
    for model in model_specs:
        if model.payloadType != ModelPayload.SwaptionModelSpec:
            continue
        calibration = getattr(model.payload, "hwCalibration", None)
        raw_id = getattr(calibration, "swapIndexId", None)
        if not raw_id:
            continue
        swap_index_id = raw_id.decode() if isinstance(raw_id, bytes) else str(raw_id)
        out.append(
            (
                swap_index_id,
                ModelTranslationError,
                {"model": str(model.id), "field": "hw_calibration.swap_index_id"},
            )
        )
    return out


def swap_indices_for_vol_surfaces(
    vol_specs: Sequence[VolSurfaceSpecT],
    *,
    float_index_id: str | None,
    overnight: bool,
    supplied_ids: frozenset[str] = frozenset(),
    model_specs: Sequence[ModelSpecT] = (),
) -> list[SwapIndexDefT]:
    """The ``SwapIndexDef``s the translated swaption surfaces and models need registered.

    One per distinct ``swap_index_id`` of a smile-cube / SABR-params /
    SABR-calibrate surface or of a Hull-White model calibrated in the request
    (its basket's ``hw_calibration.swap_index_id``; without it a model on a
    constant / ATM-matrix surface cannot be calibrated), built from
    :data:`_KNOWN_SWAP_INDICES` on the request's float index (``float_index_id``,
    already in ``rates.indices``). Ids in ``supplied_ids`` (the caller attaches
    its own defs) are skipped; an id that is neither supplied nor known is a
    typed 422, so the engine never sees a reference it cannot resolve.
    """

    out: list[SwapIndexDefT] = []
    seen: set[str] = set(supplied_ids)
    for swap_index_id, error_cls, detail in _referenced_swap_indices(vol_specs, model_specs):
        if swap_index_id in seen:
            continue
        known = _KNOWN_SWAP_INDICES.get(swap_index_id)
        if known is None:
            owner = "Swaption vol surface" if "vol_surface" in detail else "Swaption model"
            raise error_cls(
                f"{owner} references swap index {swap_index_id!r}, which the "
                f"orchestrator cannot register; use one of {sorted(_KNOWN_SWAP_INDICES)}.",
                details=[{**detail, "swap_index_id": swap_index_id}],
            )
        # The swap index is built on the trade's float index; without one (the
        # vol tools calibrate a surface, no trade) it is built on the index the
        # standard swap index is defined on (EUR_SWAP_6M → EURIBOR_6M).
        out.append(
            _build_known_swap_index(
                swap_index_id,
                known,
                float_index_id=float_index_id or _CATALOG_SWAP_INDEX_FLOAT[swap_index_id],
                overnight=overnight if float_index_id is not None else False,
            )
        )
        seen.add(swap_index_id)
    return out


@dataclass(frozen=True, slots=True)
class _CellResolvedVolSurface:
    """A resolved vol surface whose quote-linked grid cells were substituted."""

    id: UUID | None
    name: str
    kind: str
    payload: Mapping[str, Any]


def _resolve_linked_vol_cells(
    vol_surface: ResolvedVolSurfaceLike,
    quote_map: Mapping[str, float],
    missing_quotes: list[str],
) -> ResolvedVolSurfaceLike:
    """Substitute quote-linked grid cells from the request's resolved quotes.

    The same resolver (:mod:`quantra_orchestrator.pricing.vol_cell_quotes`)
    the vol tools use, applied on every pricing path: a linked cell
    (non-empty ``quote_ids`` entry) takes the MD value resolved at the
    request's as-of; an id missing from ``quote_map`` joins the request's
    batched ``missing_quotes`` (one ``*_quote_resolution_failed`` 422, nothing
    sent); a cell with neither a number nor a quote id is a typed 422
    (never sent as 0). A surface without linked cells is returned unchanged.
    """

    payload = vol_surface.payload or {}
    surface_id = resolved_vol_surface_id(vol_surface)
    refs, problems = scan_vol_surface_cells(surface_id, payload)
    if problems:
        raise VolSurfaceTranslationError(
            f"{len(problems)} vol grid cell(s) of {surface_id!r} cannot be sent to the "
            "engine (neither a numeric value nor a quote id).",
            details=[p.as_detail() for p in problems[:50]],
        )
    if not refs:
        return vol_surface
    values: dict[str, float] = {}
    for ref in refs:
        if ref.quote_id in quote_map:
            values[ref.quote_id] = float(quote_map[ref.quote_id])
        else:
            missing_quotes.append(ref.quote_id)
            # Placeholder only: the batched QuoteResolutionError fires before
            # anything reaches the engine.
            values[ref.quote_id] = 0.0
    return _CellResolvedVolSurface(
        id=vol_surface.id,
        name=vol_surface.name,
        kind=vol_surface.kind,
        payload=substitute_vol_surface_cells(payload, values),
    )


@_scoped(VolSurfaceTranslationError, "Vol surface", "vol_surface")
def translate_vol_surface(
    vol_surface: ResolvedVolSurfaceLike,
    quote_map: Mapping[str, float],
    *,
    default_reference_date: str,
    missing_quotes: list[str],
) -> VolSurfaceSpecT:
    """Translate one resolved vol surface → a ``VolSurfaceSpec`` (kind dispatch).

    Maps ``SwaptionVolSpec`` (swaption) and ``BlackVolSpec`` / ``SviVolSpec`` /
    ``SsviVolSpec`` (equity).
    An unmapped kind rejects (:class:`UnknownVolSurfaceKindError`) rather than
    falling back to a canonical surface. Quote-linked grid cells are resolved
    from ``quote_map`` first (:func:`_resolve_linked_vol_cells`).
    """

    vol_surface = _resolve_linked_vol_cells(vol_surface, quote_map, missing_quotes)

    if vol_surface.kind == "SwaptionVolSpec":
        return _translate_swaption_vol_surface(
            vol_surface,
            quote_map,
            default_reference_date=default_reference_date,
            missing_quotes=missing_quotes,
        )
    if vol_surface.kind == "BlackVolSpec":
        return _translate_black_vol_surface(
            vol_surface,
            quote_map,
            default_reference_date=default_reference_date,
            missing_quotes=missing_quotes,
        )
    if vol_surface.kind in ("SviVolSpec", "SsviVolSpec"):
        return translate_engine_black_payload(
            vol_surface, vol_surface.kind, as_of=default_reference_date
        )
    raise UnknownVolSurfaceKindError(vol_surface.kind)


_MODEL_PAYLOAD_KEYS: Final[frozenset[str]] = frozenset(
    {
        "param_mode",
        "hw_a",
        "hw_sigma",
        "lattice_steps",
        "hw_calibration",
        "model_type",
        "description",
        "provenance",
        "seed_example",
    }
)
_HULL_WHITE_KEYS: Final[frozenset[str]] = frozenset(
    {"param_mode", "hw_a", "hw_sigma", "lattice_steps", "hw_calibration"}
)


def _apply_hull_white(swaption_model: SwaptionModelSpecT, config: Mapping[str, Any]) -> None:
    """Read the Hull-White parameters for ``param_mode`` (Explicit or Calibrate)."""

    swaption_model.paramMode = enum_value(
        ModelParamMode, config.get("param_mode"), ModelParamMode.Explicit, "param_mode"
    )
    swaption_model.latticeSteps = int_value(
        config.get("lattice_steps"), 50, "lattice_steps", minimum=1
    )
    if swaption_model.paramMode == ModelParamMode.Explicit:
        # Absent parameters keep the schema values (they are only starting
        # points when the model is calibrated by /v1/calibrate-swaption-model);
        # pricing requires them stated (:func:`require_priceable_model`).
        swaption_model.hwA = float_value(config.get("hw_a"), swaption_model.hwA, "hw_a")
        swaption_model.hwSigma = float_value(
            config.get("hw_sigma"), swaption_model.hwSigma, "hw_sigma"
        )
        if swaption_model.hwSigma <= 0:
            raise invalid("hw_sigma", config.get("hw_sigma"), "must be greater than 0")
    else:
        calibration = config.get("hw_calibration")
        if not isinstance(calibration, Mapping):
            raise invalid(
                "hw_calibration",
                calibration,
                "param_mode Calibrate needs the calibration basket "
                "(SwaptionHwCalibrationSpec: swaption_vol_id, discount_curve_id, "
                "forwarding_curve_id, swap_index_id, expiries, tenors, ...)",
            )
        try:
            swaption_model.hwCalibration = fb_json.from_json(
                "SwaptionHwCalibrationSpec", dict(calibration)
            )
        except fb_json.FbJsonError as exc:
            raise invalid(f"hw_calibration.{exc.path}", calibration, exc.message) from exc
        for key in ("hw_a", "hw_sigma"):
            value = config.get(key)
            if value is not None:
                setattr(
                    swaption_model,
                    "hwA" if key == "hw_a" else "hwSigma",
                    float_value(value, 0.0, key),
                )


def require_priceable_model(model: ResolvedModelLike) -> None:
    """A Hull-White model used to PRICE must state its parameters.

    ``param_mode`` Explicit needs ``hw_a`` and ``hw_sigma`` (no 3 % / 1 %
    defaults on a price); Calibrate needs its basket (checked by
    :func:`translate_model`).
    """

    if model.kind != "HullWhiteLattice":
        return
    config = model.payload or {}
    if config.get("param_mode", "Explicit") != "Explicit":
        return
    with reading(ModelTranslationError, f"Model {model.name!r}", model=model.name):
        for key in ("hw_a", "hw_sigma"):
            if config.get(key) is None:
                raise invalid(key, None, "required to price on an explicit Hull-White model")


def translate_model(model: ResolvedModelLike) -> ModelSpecT:
    """Translate one resolved swaption model → a ``ModelSpec``.

    ``kind`` is an ``IrModelType`` name (``Black``, ``ShiftedBlack``,
    ``Bachelier``, ``HullWhiteLattice``); anything else is a 422. For
    ``HullWhiteLattice`` the payload must state ``param_mode``-consistent
    parameters: ``Explicit`` (the default) needs ``hw_a`` and ``hw_sigma``
    (``lattice_steps`` defaults to 50); ``Calibrate`` needs ``hw_calibration``
    (the engine's ``SwaptionHwCalibrationSpec`` object, field names in
    snake_case). The Hull-White fields are rejected on the other kinds, which
    take no parameters. A payload ``model_type`` must agree with ``kind``.
    """

    config = model.payload or {}
    model_id = resolved_model_id(model)
    with reading(ModelTranslationError, f"Model {model.name!r}", model=model.name):
        unknown = sorted(k for k in config if k not in _MODEL_PAYLOAD_KEYS)
        if unknown:
            raise invalid(
                unknown[0],
                config.get(unknown[0]),
                "not a model parameter",
                allowed=sorted(_MODEL_PAYLOAD_KEYS),
            )
        swaption_model = SwaptionModelSpecT()
        swaption_model.modelType = enum_value(IrModelType, model.kind, 0, "kind")
        payload_type = config.get("model_type")
        if payload_type is not None and payload_type != model.kind:
            raise invalid("model_type", payload_type, f"disagrees with kind {model.kind!r}")
        if swaption_model.modelType == IrModelType.HullWhiteLattice:
            _apply_hull_white(swaption_model, config)
        else:
            stray = sorted(k for k in _HULL_WHITE_KEYS if config.get(k) is not None)
            if stray:
                raise invalid(
                    stray[0],
                    config.get(stray[0]),
                    f"Hull-White parameter on a {model.kind} model (it takes none)",
                )

    spec = ModelSpecT()
    spec.id = model_id
    spec.payloadType = ModelPayload.SwaptionModelSpec
    spec.payload = swaption_model
    return spec


# ---------------------------------------------------------------------------
# Credit-curve translation (cds)
# ---------------------------------------------------------------------------
# credit-curve minimal translatable contract
# -------------------------------------------------
# Per resolved credit curve (read off the product's ``ResolvedCreditCurve``,
# already validated by the cds assembler — credit curves bypass MD):
# * ``id`` / ``name`` — the per-trade ``creditCurveId`` reference.
#   ``ResolvedCreditCurve`` always carries a ``name`` so an id is always
#   derivable; never rejects.
# * ``recovery_rate`` (**required**, top-level on the resolved entity) — the
#   engine bootstrap and the flat path both consume it; the assembler pins it in
#   ``[0, 1]``. Honoured verbatim, never the canonical 40 %.
# * ``body`` — the hazard inputs. **Exactly one** of two shapes drives the spec:
#     - a positive ``flat_hazard_rate`` → the flat path. The engine prices a
#       flat curve and **ignores** any inline quotes, so
#       the translator emits ``flatHazardRate`` and **no** quotes.
#     - inline ``points`` (par-spread / upfront, no ``quote_id``) →
#       the bootstrap path. The translator emits ``quotes[]`` and pins
#       ``flatHazardRate = 0`` so the engine bootstraps the supplied term
#       structure. This is the HARD invariant the
#       :class:`CreditCurveInvariantError` guard defends.
#   A ``flat_hazard_rate`` of exactly ``0`` with no quotes is a faithful (if
#   degenerate) flat-zero curve, emitted as-is. A body with neither is a
#   :class:`CreditCurveTranslationError` (→ 422; the assembler already rejects
#   it upstream — this is the belt-and-braces copy). No canonical fallback
# * ``body`` convention fields (calendar / day-counter / interpolator /
#   reference-date / ``helper_conventions``) — read by FB enum member name when
# present, documented default otherwise (loose metadata). ``calendar`` is
#   always non-Null (defaults to ``TARGET``). The live portal sends these; the
#   defaults are a robustness fallback for loose storage.
# * any **extra** field is preserved-but-ignored (forward-compat).
# The cds *model* (``MidPoint`` engine) is pure config — not an ``app.*``
# resolved entity and never MD-resolved — so it survives as a default
# (:data:`DEFAULT_CDS_MODEL_ID`), the credit analogue of the bonds coupon pricer
# . The per-trade ``model`` ref points at that id; it is not a
# ``CANONICAL_*`` discarded-input leak.

# ``DEFAULT_CDS_MODEL_ID`` (imported from ``_fb_helpers``) is the
# ``ModelSpec.id`` the default MidPoint cds model is published under; the
# per-trade ``PriceCDS.model`` ref points at it.

_CDS_QUOTE_KEYS_PAR_SPREAD: Final[tuple[str, ...]] = (
    "quoted_par_spread",
    "quotedParSpread",
)
_CDS_QUOTE_KEYS_UPFRONT: Final[tuple[str, ...]] = ("quoted_upfront", "quotedUpfront")
_CDS_QUOTE_KEYS_RUNNING: Final[tuple[str, ...]] = ("running_coupon", "runningCoupon")


def resolved_credit_curve_id(credit_curve: ResolvedCreditCurveLike) -> str:
    """Derive the stable engine-facing credit-curve id from a resolved entity.

    The ``app.credit_curves`` UUID as text when the curve came from a row, else
    the inline name. ``ResolvedCreditCurve`` guarantees a non-empty name, so
    this never falls back to the canonical ``credit`` id.
    """

    return str(credit_curve.id) if credit_curve.id is not None else credit_curve.name


def _build_cds_helper_conventions(raw: object) -> CdsHelperConventionsT:
    """Build the CDS helper-conventions block from the body, with ISDA defaults.

    Reads the ``helper_conventions`` sub-body when present; the defaults match
    the engine's ``cds_request.json`` fixture (Quarterly / Following /
    TwentiethIMM / Actual365Fixed / MidPoint). Loose metadata — never
    rejects.
    """

    body: Mapping[str, Any] = raw if isinstance(raw, Mapping) else {}
    conv = CdsHelperConventionsT()
    conv.settlementDays = _int(body.get("settlement_days"), 0, "settlement_days")
    conv.frequency = _enum(Frequency, body.get("frequency"), Frequency.Quarterly, "frequency")
    conv.businessDayConvention = _enum(
        BusinessDayConvention,
        body.get("business_day_convention"),
        BusinessDayConvention.Following,
        "business_day_convention",
    )
    conv.dateGenerationRule = _enum(
        DateGenerationRule,
        body.get("date_generation_rule"),
        DateGenerationRule.TwentiethIMM,
        "date_generation_rule",
    )
    conv.lastPeriodDayCounter = _enum(
        DayCounter,
        body.get("last_period_day_counter"),
        DayCounter.Actual360,
        "last_period_day_counter",
    )
    conv.settlesAccrual = _bool(body.get("settles_accrual"), True, "settles_accrual")
    conv.paysAtDefaultTime = _bool(body.get("pays_at_default_time"), True, "pays_at_default_time")
    conv.rebatesAccrual = _bool(body.get("rebates_accrual"), True, "rebates_accrual")
    conv.helperModel = _enum(
        CdsHelperModel, body.get("helper_model"), CdsHelperModel.MidPoint, "helper_model"
    )
    return conv


def _credit_quote_tenor(point: Mapping[str, Any]) -> PeriodT:
    """Read a CDS quote tenor: ``"5Y"``, ``{n, unit}`` or the split keys; missing → 422."""

    period = period_from_fields(point)
    if period is None or period[0] <= 0:
        raise CreditCurveTranslationError(
            "CdsQuote point is missing a usable tenor "
            '(``"5Y"`` / ``{n, unit}`` / ``tenor_number``+``tenor_time_unit``).',
            details=[{"role": "credit", "missing_field": "tenor"}],
        )
    return make_period(*period)


def _build_credit_curve_quote(index: int, raw: Mapping[str, Any]) -> CdsQuoteT:
    """Translate one inline credit-curve point → a ``CdsQuote`` (par-spread / upfront).

    The value is **inline** (credit curves never carry ``quote_id``s); a
    point that nonetheless references one, or carries neither a par-spread nor
    an upfront, is a :class:`CreditCurveTranslationError` (→ 422).
    """

    if _first_str(raw, _QUOTE_KEYS) is not None:
        raise CreditCurveTranslationError(
            f"Credit-curve point {index} references a vendor quote id; credit "
            "curves carry inline hazard inputs only.",
            details=[{"role": "credit", "point_index": index}],
        )

    quote = CdsQuoteT()
    quote.tenor = _credit_quote_tenor(raw)

    declared = raw.get("quote_type") or raw.get("quoteType")
    par = _opt_number(raw, _CDS_QUOTE_KEYS_PAR_SPREAD)
    upfront = _opt_number(raw, _CDS_QUOTE_KEYS_UPFRONT)

    want_upfront = declared == "Upfront" or (par is None and upfront is not None)
    if want_upfront:
        if upfront is None:
            raise CreditCurveTranslationError(
                f"Credit-curve point {index} is an Upfront quote but carries no "
                "``quoted_upfront`` value.",
                details=[{"role": "credit", "point_index": index}],
            )
        quote.quoteType = CdsQuoteType.Upfront
        quote.quotedUpfront = upfront
        running = _opt_number(raw, _CDS_QUOTE_KEYS_RUNNING)
        if running is None:
            raise CreditCurveTranslationError(
                f"Credit-curve point {index} is an Upfront quote without its "
                "``running_coupon`` (the standard coupon the upfront is quoted against, "
                "e.g. 0.01 or 0.05).",
                details=[
                    {"role": "credit", "point_index": index, "missing_field": "running_coupon"}
                ],
            )
        quote.runningCoupon = running
        return quote

    if par is None:
        raise CreditCurveTranslationError(
            f"Credit-curve point {index} has neither an inline "
            "``quoted_par_spread`` nor a ``quoted_upfront`` value.",
            details=[{"role": "credit", "point_index": index}],
        )
    quote.quoteType = CdsQuoteType.ParSpread
    quote.quotedParSpread = par
    return quote


def _opt_number(inner: Mapping[str, Any], keys: tuple[str, ...]) -> float | None:
    """Return the first key whose value is a real (non-bool) number, else ``None``."""

    for key in keys:
        value = inner.get(key)
        if not isinstance(value, bool) and isinstance(value, (int, float)):
            return float(value)
    return None


def _guard_credit_curve_invariant(spec: CreditCurveSpecT) -> None:
    """Reject a spec that pairs inline quotes with a non-zero flat hazard.

    Belt-and-braces: the translator never builds this pairing, but a future
    refactor that did would silently lose the term structure to the engine's
    flat-curve override in the engine. See :class:`CreditCurveInvariantError`.
    """

    # the bootstrap path now leaves flatHazardRate None (absent on the
    # wire, 0.2.0 presence semantics); only a genuine POSITIVE flat hazard
    # paired with quotes is the illegal pairing this guards.
    if spec.quotes and spec.flatHazardRate not in (None, 0.0):
        raise CreditCurveInvariantError(spec.flatHazardRate, len(spec.quotes))


@_scoped(CreditCurveTranslationError, "Credit curve", "credit_curve")
def translate_credit_curve(
    credit_curve: ResolvedCreditCurveLike,
    *,
    default_reference_date: str,
) -> CreditCurveSpecT:
    """Translate one resolved credit curve → a faithful ``CreditCurveSpec``.

    Flat path (positive ``flat_hazard_rate``) emits ``flatHazardRate`` and no
    quotes; bootstrap path (inline par-spread / upfront ``points``) emits
    ``quotes[]`` and pins ``flatHazardRate = 0`` (the HARD invariant). Never the
    canonical 2 % / 40 % fixture. Credit curves bypass MD, so there
    is no quote substitution here.
    """

    body = credit_curve.body or {}
    spec = CreditCurveSpecT()
    spec.id = resolved_credit_curve_id(credit_curve)
    # Credit quotes are tenor-relative (and a flat hazard has no dates):
    # anchored at the pricing date.
    spec.referenceDate = default_reference_date
    spec.calendar = _enum(Calendar, body.get("calendar"), Calendar.TARGET, "calendar")
    # A curve bootstrapped from par-spread quotes: the engine also uses this
    # day counter as the helpers' premium accrual basis, so it defaults to
    # Actual/360 (the CDS market's premium basis and the trade default). A
    # flat hazard rate is a rate on Actual/365F time and keeps that default.
    bootstrapped = bool(body.get("points") or body.get("quotes"))
    spec.dayCounter = _enum(
        DayCounter,
        body.get("day_counter"),
        DayCounter.Actual360 if bootstrapped else DayCounter.Actual365Fixed,
        "day_counter",
    )
    spec.recoveryRate = float(credit_curve.recovery_rate)
    spec.curveInterpolator = _enum(
        Interpolator,
        body.get("curve_interpolator") or body.get("interpolator"),
        Interpolator.LogLinear,
        "curve_interpolator",
    )
    spec.helperConventions = _build_cds_helper_conventions(body.get("helper_conventions"))

    flat = _opt_number(body, ("flat_hazard_rate", "flatHazardRate"))
    if body.get("points") is not None and body.get("quotes") is not None:
        raise CreditCurveTranslationError(
            "Credit-curve body carries both ``points`` and ``quotes``; use ``points``.",
            details=[{"role": "credit", "field": "quotes", "rule": "duplicate_key"}],
        )
    if flat is not None and flat > 0.0 and (body.get("points") or body.get("quotes")):
        raise CreditCurveTranslationError(
            "Credit-curve body carries both a positive ``flat_hazard_rate`` and quote "
            "``points``: one of them would be ignored. Keep one.",
            details=[{"role": "credit", "field": "flat_hazard_rate", "rule": "flat_and_points"}],
        )
    if flat is not None and flat > 0.0:
        # Flat path: the engine ignores quotes when flat_hazard_rate > 0,
        # so we emit the hazard rate and no quotes.
        spec.flatHazardRate = flat
    else:
        points = body.get("points") or body.get("quotes")
        quotes: list[CdsQuoteT] = []
        if isinstance(points, list):
            for index, raw in enumerate(points):
                if not isinstance(raw, Mapping):
                    raise CreditCurveTranslationError(
                        f"Credit-curve point {index} is not an object.",
                        details=[{"role": "credit", "point_index": index}],
                    )
                quotes.append(_build_credit_curve_quote(index, raw))
        if quotes:
            # Bootstrap path: the term structure is bootstrapped from the
            # quotes. The engine's credit-curve construction is presence-
            # based: a PRESENT flat_hazard_rate (incl. a genuine 0) pins a
            # flat-hazard curve and IGNORES the quotes; only an ABSENT
            # flat_hazard_rate bootstraps from them. Because the request
            # builder forces defaults, the historical ``flatHazardRate = 0.0``
            # would land as a present 0 and silently zero out the credit curve
            # (protection leg → 0). Leave it None so it is OMITTED from the
            # wire → the quotes drive the bootstrap.
            spec.quotes = quotes
            spec.flatHazardRate = None
        elif flat is not None:
            # A flat-zero curve with no quotes — faithful (if degenerate).
            spec.flatHazardRate = flat
        else:
            raise CreditCurveTranslationError(
                "Credit-curve body has neither a positive ``flat_hazard_rate`` "
                "nor inline par-spread / upfront quotes; cannot bootstrap.",
                details=[
                    {"role": "credit", "credit_curve": resolved_credit_curve_id(credit_curve)}
                ],
            )

    _guard_credit_curve_invariant(spec)
    return spec


# ---------------------------------------------------------------------------
# Equity spot + underlier translation (equity_options)
# ---------------------------------------------------------------------------
# equity underlier minimal translatable contract
# -----------------------------------------------------
# Per resolved spot (read off the product's ``ResolvedSpotQuote``, already
# validated by the equity assembler):
# * a **value source** (**required**) — either an inline ``value`` (the
#   ``SpotQuoteRef`` inline branch, which short-circuits MD) or a ``canonical_id``
# that resolves against the MD map (equity options does NOT bypass MD).
#   An unresolved ``canonical_id`` → :class:`QuoteResolutionError` (→ 422, batched
#   with the curve / surface quotes); neither present →
#   :class:`SpotTranslationError` (→ 422). The resolved
#   value is written into the underlier-spot ``QuoteSpec.value`` and no quote id
#   reaches the engine.
# * ``canonical_id`` — the resolved spot quote id: the ``QuoteSpec.id`` the
#   ``EquityUnderlyingSpec.spotQuoteId`` references, and the underlier id the
#   per-trade ``EquityOption.underlyingId`` references. An inline-only spot (no
#   canonical id) falls back to the documented default ids below — a structural
#   placeholder for a not-yet-identified underlier, not a discarded resolved
#   input.
# The equity *model* (analytic Black-Scholes engine) is pure config — not an
# ``app.*`` resolved entity and never MD-resolved — so it survives as a default
# (:data:`DEFAULT_EQUITY_MODEL_ID`), the equity analogue of the cds MidPoint
# model. The per-trade ``model`` ref points at that id; it is not a
# ``CANONICAL_*`` discarded-input leak.

# ``DEFAULT_EQUITY_MODEL_ID`` (imported from ``_fb_helpers``) is the
# ``ModelSpec.id`` the default analytic Black-Scholes equity model is
# published under; the per-trade ``PriceEquityOption.model`` ref points at it.

DEFAULT_EQUITY_SPOT_QUOTE_ID: Final[str] = "equity_spot"
"""``QuoteSpec.id`` an inline-only spot (no ``canonical_id``) is published under;
the ``EquityUnderlyingSpec.spotQuoteId`` references the same id."""

DEFAULT_EQUITY_UNDERLYING_ID: Final[str] = "equity_underlying"
"""``EquityUnderlyingSpec.id`` an inline-only spot (no ``canonical_id``) is
published under; the per-trade ``EquityOption.underlyingId`` references it."""

DEFAULT_EQUITY_CURRENCY: Final[str] = "USD"
"""Currency the ``EquityUnderlyingSpec`` carries (loose engine metadata —
the resolved shapes do not expose the underlier currency to the translator)."""


def resolved_spot_quote_id(spot: ResolvedSpotQuoteLike) -> str:
    """Derive the stable engine-facing spot quote id from a resolved entity.

    The spot's vendor ``canonical_id`` when one was supplied, else the documented
    inline-spot default. The ``EquityUnderlyingSpec.spotQuoteId`` references the
    same id.
    """

    return spot.canonical_id or DEFAULT_EQUITY_SPOT_QUOTE_ID


def resolved_underlier_id(spot: ResolvedSpotQuoteLike) -> str:
    """Derive the stable engine-facing underlier id from a resolved entity.

    The underlier is identified by its spot's market identity, so the resolved
    ``canonical_id`` is the faithful id when supplied; an inline-only spot falls
    back to the documented default. The per-trade ``EquityOption.underlyingId``
    references the same id, never ``CANONICAL_EQUITY_UNDERLYING_ID``.
    """

    return spot.canonical_id or DEFAULT_EQUITY_UNDERLYING_ID


def dividend_curve_id(resolved: ResolvedMarketData) -> str:
    """Return the resolved dividend-yield curve id the underlier references.

    Reads the dividend role off the role map; falls back to the second resolved
    curve (the equity assembler hands the route discount-first, dividend-second)
    and finally the first, so the path stays robust for a role-less caller.
    ``build_pricing_from_resolved`` has already rejected the empty-curve case.
    """

    by_role = resolved.curve_id_for_role(CurveRole.DIVIDEND)
    if by_role is not None:
        return by_role
    curves = resolved.curves
    return resolved_curve_id(curves[1] if len(curves) > 1 else curves[0])


@_scoped(SpotTranslationError, "Equity spot", "spot")
def translate_spot_quote(
    spot: ResolvedSpotQuoteLike,
    quote_map: Mapping[str, float],
    *,
    missing_quotes: list[str],
) -> QuoteSpecT:
    """Translate the resolved equity spot → the underlier-spot ``QuoteSpec``.

    The id honours the resolved entity (:func:`resolved_spot_quote_id`); the
    value is the inline ``value`` when supplied (the MD short-circuit branch),
    else the MD-resolved value for the spot's ``canonical_id``. An unresolved
    ``canonical_id`` is appended to ``missing_quotes`` (batched into the request's
    single :class:`QuoteResolutionError`); a spot with no value source at all is a
    :class:`SpotTranslationError`. The engine never sees a quote id.
    """

    quote = QuoteSpecT()
    quote.id = resolved_spot_quote_id(spot)
    quote.kind = QuoteKind.Price
    quote.quoteType = QuoteType.Curve

    if spot.value is not None:
        quote.value = float(spot.value)
        return quote
    if spot.canonical_id:
        if spot.canonical_id in quote_map:
            quote.value = float(quote_map[spot.canonical_id])
        else:
            missing_quotes.append(spot.canonical_id)
        return quote

    raise SpotTranslationError(
        "Equity spot has neither an inline ``value`` nor a ``canonical_id``.",
        details=[{"role": "spot"}],
    )


def _build_equity_underlying(resolved: ResolvedMarketData) -> EquityUnderlyingSpecT:
    """Build the ``EquityUnderlyingSpec`` from the resolved spot + dividend curve.

    The id / spot-quote id honour the resolved spot entity and the
    ``dividendYieldCurveId`` honours the resolved dividend curve id — never the
    canonical underlier / dividend ids. ``resolved.spot`` is non-``None`` at the
    one call site.
    """

    spot = resolved.spot
    assert spot is not None  # guarded by the caller (spot-present branch)
    underlying = EquityUnderlyingSpecT()
    underlying.id = resolved_underlier_id(spot)
    # The underlying trades in its discount curve's currency (metadata only).
    discount_id = resolved.curve_id_for_role(CurveRole.DISCOUNT)
    currencies = [
        getattr(c, "currency", None)
        for c in resolved.curves
        if discount_id is None or resolved_curve_id(c) == discount_id
    ]
    underlying.currency = next(
        (c for c in currencies if isinstance(c, str) and c), DEFAULT_EQUITY_CURRENCY
    )
    underlying.spotQuoteId = resolved_spot_quote_id(spot)
    underlying.dividendYieldCurveId = dividend_curve_id(resolved)
    return underlying


# ---------------------------------------------------------------------------
# Inflation index + curve translation (swaps_inflation)
# ---------------------------------------------------------------------------
# inflation minimal translatable contract
# ----------------------------------------------
# An inflation swap bundles three resolved inputs:
# * the **nominal** discount curve — a plain rates ``ResolvedCurve`` whose helper
#   points translate through :func:`translate_curve` into ``rates.curves`` (the
#   per-trade ``discountingCurve`` and the inflation curve's ``discountCurveId``
# both reference its resolved id). It rides in :attr:`ResolvedMarketData.curves`.
# * the **inflation** ``ResolvedCurve`` — rates-shaped storage (it flows
#   through MD) but its helper points are ZCIIS / YYIIS inflation-swap helpers,
#   so it is translated by :func:`translate_inflation_curve` into an
#   ``InflationCurveSpec`` under ``Pricing.inflation.inflationCurves`` (not
# ``rates.curves``). Each point's ``quoteValue`` is quote-substituted
#   exactly like a rates point; the engine never sees a ``quote_id``.
# * the ``ResolvedInflationIndex`` — **not** MD-resolved: its body's
#   historical fixings + conventions are consumed verbatim by
#   :func:`translate_inflation_index` into an ``InflationIndexSpec`` under
#   ``Pricing.inflation.inflationIndices``. The per-trade ``inflationIndexId`` and
#   the inflation curve's ``indexId`` both reference its resolved ``index_id``
# , never ``CANONICAL_INFLATION_INDEX_ID``.
# The **ZCIIS-vs-YYIIS discriminator** is read off
# ``shared_inputs["swap_kind"]`` by the engine_io and threaded in as the
# ``inflation_swap_kind`` argument to :func:`build_pricing_from_resolved`; it
# selects the ``InflationCurveKind`` (ZeroInflation / YoYInflation) for both the
# index and the curve, and the helper kind for each curve point. It is **never**
# moved into :class:`ResolvedMarketData` (keeping the seam intact).

DEFAULT_INFLATION_CURRENCY: Final[str] = "EUR"
"""Currency an ``InflationIndexSpec`` carries when neither the resolved entity
nor its body names one (loose engine metadata; matches the canonical
EU-HICP fixture's currency)."""

_SWAP_KIND_ZERO_COUPON: Final[str] = "zero_coupon"
_SWAP_KIND_YEAR_ON_YEAR: Final[str] = "year_on_year"

_INFLATION_FAMILY_NAME_KEYS: Final[tuple[str, ...]] = (
    "family_name",
    "familyName",
    "name",
)
_INFLATION_VALUE_KEYS: Final[tuple[str, ...]] = ("quote_value", "quoteValue", "rate")
_OBSERVATION_LAG_KEYS: Final[tuple[str, ...]] = (
    "swap_observation_lag",
    "swapObservationLag",
    "observation_lag",
    "observationLag",
)
_AVAILABILITY_LAG_KEYS: Final[tuple[str, ...]] = (
    "availability_lag",
    "availabilityLag",
)


def resolved_inflation_index_id(index: ResolvedInflationIndexLike) -> str:
    """Derive the engine-facing inflation-index id from a resolved entity.

    Unlike curves (which the engine keys by ``app.*`` UUID), the engine references
    an inflation index by its **string** ``index_id`` (e.g. ``"EUHICP"``): the
    swap body's ``inflation_index_id`` and the ``InflationCurveSpec.indexId`` both
    point at it. ``ResolvedInflationIndex`` guarantees a non-empty ``index_id``,
    so this never falls back to ``CANONICAL_INFLATION_INDEX_ID``.
    """

    return index.index_id


_YOY_SUFFIX: Final[str] = "_YOY"


def _yoy_mode(index: ResolvedInflationIndexLike) -> str:
    """How a year-on-year swap reads this index.

    ``native``: the index is declared ``YoYInflation`` with no underlying zero
    index, so its fixings are year-on-year rates. ``derived`` (every other
    case): the index carries CPI levels; the YoY index is derived from it
    (ratio of levels a year apart) and its fixings stay levels.
    """

    body = index.body or {}
    if body.get("kind") == "YoYInflation" and not body.get("underlying_zero_index_id"):
        return "native"
    return "derived"


def inflation_trade_index_id(index: ResolvedInflationIndexLike, *, swap_kind: str) -> str:
    """The index id the inflation curve and the swap reference.

    For a year-on-year swap on a CPI-level index this is the derived YoY index
    (``<index_id>_YOY``); otherwise the index itself.
    """

    index_id = resolved_inflation_index_id(index)
    if swap_kind == _SWAP_KIND_YEAR_ON_YEAR and _yoy_mode(index) == "derived":
        return f"{index_id}{_YOY_SUFFIX}"
    return index_id


def _period_from(
    body: Mapping[str, Any],
    keys: tuple[str, ...],
    *,
    default_n: int,
    default_unit: int,
) -> PeriodT:
    """Read a period (``"3M"`` or ``{n, unit}``) off the first present key, else the default."""

    for key in keys:
        raw = body.get(key)
        if raw is not None:
            try:
                n, unit = parse_period(raw)
            except PeriodError as exc:
                raise invalid(key, raw, str(exc)) from None
            return make_period(n, unit)
    return make_period(default_n, default_unit)


def _build_inflation_fixings(
    index: ResolvedInflationIndexLike, body: Mapping[str, Any]
) -> list[FixingT]:
    """Translate the index body's historical CPI fixings verbatim.

    Each ``fixings[]`` entry is a ``{"date", "value"}`` pair (the historical CPI
    level, not a vendor quote). Absent → an empty list (faithful to a body that
    supplied none; no canonical fallback). A malformed block (not a list, or an
    entry missing a ``date`` / numeric ``value``) →
    :class:`InflationIndexTranslationError` (→ 422).
    """

    raw = body.get("fixings")
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise InflationIndexTranslationError(
            "Inflation index ``fixings`` must be a list of ``{date, value}`` objects.",
            details=[{"inflation_index": resolved_inflation_index_id(index)}],
        )
    fixings: list[FixingT] = []
    for position, entry in enumerate(raw):
        date_value = entry.get("date") if isinstance(entry, Mapping) else None
        level = entry.get("value") if isinstance(entry, Mapping) else None
        if (
            not isinstance(date_value, str)
            or not date_value
            or isinstance(level, bool)
            or not isinstance(level, (int, float))
        ):
            raise InflationIndexTranslationError(
                f"Inflation index fixing {position} is missing a ``date`` "
                "string or a numeric ``value``.",
                details=[
                    {
                        "inflation_index": resolved_inflation_index_id(index),
                        "fixing_index": position,
                    }
                ],
            )
        fixing = FixingT()
        fixing.date = date_value
        fixing.value = float(level)
        fixings.append(fixing)
    return fixings


@_scoped(InflationIndexTranslationError, "Inflation index", "inflation_index")
def translate_inflation_index(
    index: ResolvedInflationIndexLike, *, swap_kind: str
) -> InflationIndexSpecT:
    """Translate one resolved inflation index → a faithful ``InflationIndexSpec``.

    The id honours the resolved entity's ``index_id``; the family name /
    conventions / fixings are read off the body with documented defaults for
    loose storage, never the canonical EU-HICP fixture. The
    ``kind`` follows the ``swap_kind`` discriminator (ZeroInflation for ZCIIS,
    YoYInflation for YYIIS) unless the body pins it explicitly. The index body
    bypasses MD — there is no quote substitution here.
    """

    body = index.body or {}
    spec = InflationIndexSpecT()
    spec.id = resolved_inflation_index_id(index)
    spec.familyName = _first_str(body, _INFLATION_FAMILY_NAME_KEYS) or index.name
    spec.currency = index.currency or _first_str(body, ("currency",)) or DEFAULT_INFLATION_CURRENCY
    spec.calendar = _enum(Calendar, body.get("calendar"), Calendar.TARGET, "calendar")
    spec.dayCounter = _enum(
        DayCounter,
        index.day_counter or body.get("day_counter"),
        DayCounter.Actual365Fixed,
        "day_counter",
    )
    spec.frequency = _enum(Frequency, body.get("frequency"), Frequency.Monthly, "frequency")
    spec.availabilityLag = _period_from(
        body, _AVAILABILITY_LAG_KEYS, default_n=2, default_unit=TimeUnit.Months
    )
    spec.observationLag = _period_from(
        body, _OBSERVATION_LAG_KEYS, default_n=3, default_unit=TimeUnit.Months
    )
    spec.interpolated = _bool(body.get("interpolated"), True, "interpolated")
    spec.revised = _bool(body.get("revised"), False, "revised")
    declared = _enum(InflationCurveKind, body.get("kind"), InflationCurveKind.ZeroInflation, "kind")
    if swap_kind == _SWAP_KIND_ZERO_COUPON and declared == InflationCurveKind.YoYInflation:
        raise invalid(
            "kind",
            body.get("kind"),
            "a zero-coupon inflation swap needs a CPI-level (ZeroInflation) index",
        )
    underlying = body.get("underlying_zero_index_id")
    if underlying is not None and underlying not in (spec.id, index.name):
        raise invalid(
            "underlying_zero_index_id",
            underlying,
            "must name this index (the year-on-year index is derived from the CPI "
            f"levels of {spec.id!r}); pass the zero index itself as the swap's index",
        )
    spec.kind = declared
    spec.fixings = _build_inflation_fixings(index, body)
    return spec


def _derived_yoy_index(zero: InflationIndexSpecT) -> InflationIndexSpecT:
    """The year-on-year index derived from a CPI-level index (no fixings of its own)."""

    yoy = InflationIndexSpecT()
    for attr, value in vars(zero).items():
        setattr(yoy, attr, value)
    yoy.id = f"{zero.id}{_YOY_SUFFIX}"
    yoy.kind = InflationCurveKind.YoYInflation
    yoy.fixings = None
    yoy.underlyingZeroIndexId = zero.id
    return yoy


def _inflation_curve_tenor(point: Mapping[str, Any]) -> PeriodT:
    """Read an inflation helper tenor: ``"5Y"``, ``{n, unit}`` or the split keys; missing → 422."""

    period = period_from_fields(point)
    if period is None or period[0] <= 0:
        raise CurveTranslationError(
            "Inflation curve point is missing a usable tenor "
            '(``"5Y"`` / ``{n, unit}`` / ``tenor_number``+``tenor_time_unit``).',
            details=[{"role": "inflation", "missing_field": "tenor"}],
        )
    return make_period(*period)


def _apply_inflation_quote_value(
    point: Mapping[str, Any],
    helper: ZeroCouponInflationSwapHelperT | YearOnYearInflationSwapHelperT,
    quote_map: Mapping[str, float],
    missing_quotes: list[str],
    curve_id: str,
) -> None:
    """Write the helper's ``quoteValue``; drop ``quote_id``.

    The FB helper carries a native ``quoteId`` field, but the engine must never
    see one — so we only set ``quoteValue`` and leave ``quoteId`` unset. An
    unresolved ``quote_id`` is appended to ``missing_quotes`` (batched into one
    422 by the caller); a point with no value source is a curve-translation error.
    """

    quote_id = _first_str(point, _QUOTE_KEYS)
    if quote_id is not None:
        if quote_id in quote_map:
            helper.quoteValue = float(quote_map[quote_id])
        else:
            missing_quotes.append(quote_id)
        return

    for key in _INFLATION_VALUE_KEYS:
        candidate = point.get(key)
        if not isinstance(candidate, bool) and isinstance(candidate, (int, float)):
            helper.quoteValue = float(candidate)
            return

    raise CurveTranslationError(
        "Inflation curve point has neither a ``quote_id`` nor an inline value "
        "(``quote_value`` / ``rate``).",
        details=[{"role": "inflation", "curve": curve_id}],
    )


def _build_inflation_helper(
    point: Mapping[str, Any], *, is_yoy: bool, nominal_curve_id: str
) -> ZeroCouponInflationSwapHelperT | YearOnYearInflationSwapHelperT:
    """Build one ZCIIS / YYIIS helper's structural fields (value applied separately).

    The YYIIS helper additionally carries the ``nominalCurveId`` link QuantLib's
    YoY bootstrap requires; both read tenor / lag / conventions off the point with
    documented defaults (loose metadata).
    """

    helper: ZeroCouponInflationSwapHelperT | YearOnYearInflationSwapHelperT
    if is_yoy:
        helper = YearOnYearInflationSwapHelperT()
        helper.nominalCurveId = nominal_curve_id
    else:
        helper = ZeroCouponInflationSwapHelperT()
    helper.tenor = _inflation_curve_tenor(point)
    helper.swapObservationLag = _period_from(
        point, _OBSERVATION_LAG_KEYS, default_n=3, default_unit=TimeUnit.Months
    )
    helper.calendar = _enum(Calendar, point.get("calendar"), Calendar.TARGET, "calendar")
    helper.paymentConvention = _enum(
        BusinessDayConvention,
        point.get("payment_convention"),
        BusinessDayConvention.ModifiedFollowing,
        "payment_convention",
    )
    helper.dayCounter = _enum(
        DayCounter, point.get("day_counter"), DayCounter.Actual365Fixed, "day_counter"
    )
    helper.observationInterpolation = _enum(
        CPIInterpolationType,
        point.get("observation_interpolation"),
        CPIInterpolationType.Linear,
        "observation_interpolation",
    )
    return helper


@_scoped(CurveTranslationError, "Inflation curve", "curve")
def translate_inflation_curve(
    curve: ResolvedCurveLike,
    quote_map: Mapping[str, float],
    *,
    swap_kind: str,
    index_id: str,
    discount_curve_id: str,
    nominal_curve_id: str,
    default_reference_date: str,
    missing_quotes: list[str],
) -> InflationCurveSpecT:
    """Translate one resolved inflation curve → a faithful ``InflationCurveSpec``.

    Points are ZCIIS or YYIIS helpers chosen by ``swap_kind``; each helper's
    ``quoteValue`` is quote-substituted. The id honours the resolved
    entity, ``indexId`` the resolved inflation index id, and ``discountCurveId``
    the resolved nominal curve id — never ``CANONICAL_*``. Convention
    fields are read off the body with documented defaults for loose storage.
    """

    body = curve.body or {}
    is_yoy = swap_kind == _SWAP_KIND_YEAR_ON_YEAR
    spec = InflationCurveSpecT()
    spec.id = resolved_curve_id(curve)
    # Inflation swap quotes are tenor-relative; the base fixing date follows
    # from as_of and the observation lag: anchored at the pricing date.
    spec.referenceDate = default_reference_date
    spec.calendar = _enum(Calendar, body.get("calendar"), Calendar.TARGET, "calendar")
    spec.businessDayConvention = _enum(
        BusinessDayConvention,
        body.get("business_day_convention"),
        BusinessDayConvention.ModifiedFollowing,
        "business_day_convention",
    )
    spec.dayCounter = _enum(
        DayCounter,
        curve.day_counter or body.get("day_counter"),
        DayCounter.Actual365Fixed,
        "day_counter",
    )
    spec.interpolator = _enum(
        Interpolator, body.get("interpolator"), Interpolator.Linear, "interpolator"
    )
    spec.bootstrapAccuracy = _float(body.get("bootstrap_accuracy"), 1.0e-12, "bootstrap_accuracy")
    spec.kind = InflationCurveKind.YoYInflation if is_yoy else InflationCurveKind.ZeroInflation
    spec.indexId = index_id
    spec.discountCurveId = discount_curve_id
    spec.allowExtrapolation = _bool(body.get("allow_extrapolation"), True, "allow_extrapolation")

    points: list[InflationPointWrapperT] = []
    for position, raw in enumerate(curve.points):
        if not isinstance(raw, Mapping):
            raise CurveTranslationError(
                f"Inflation curve {spec.id} point {position} is not an object.",
                details=[{"role": "inflation", "curve": spec.id, "point_index": position}],
            )
        nested = raw.get("point")
        inner: Mapping[str, Any] = nested if isinstance(nested, Mapping) else raw
        try:
            helper = _build_inflation_helper(
                inner, is_yoy=is_yoy, nominal_curve_id=nominal_curve_id
            )
            _apply_inflation_quote_value(inner, helper, quote_map, missing_quotes, spec.id)
        except CurveTranslationError as exc:
            exc.details = [
                {"curve": spec.id, "point_index": position, **detail}
                for detail in (exc.details or [{}])
            ]
            raise
        wrapper = InflationPointWrapperT()
        wrapper.pointType = (
            InflationPoint.YearOnYearInflationSwapHelper
            if is_yoy
            else InflationPoint.ZeroCouponInflationSwapHelper
        )
        wrapper.point = helper
        points.append(wrapper)
    spec.points = points
    return spec


def _build_inflation_market_data(
    resolved: ResolvedMarketData,
    quote_map: Mapping[str, float],
    *,
    swap_kind: str,
    missing_quotes: list[str],
) -> InflationMarketDataT:
    """Build the ``InflationMarketData`` block from the resolved index + curve.

    The inflation index id / nominal-discount-curve id are derived from the
    resolved entities and threaded into the curve so the engine links the
    bootstrap. ``resolved.inflation_index`` is non-``None`` at the one call site.
    """

    index = resolved.inflation_index
    assert index is not None  # guarded by the caller (inflation-present branch)
    nominal_id = resolved.curve_id_for_role(CurveRole.NOMINAL) or resolved_curve_id(
        resolved.curves[0]
    )
    index_id = inflation_trade_index_id(index, swap_kind=swap_kind)

    inflation = InflationMarketDataT()
    base_spec = translate_inflation_index(index, swap_kind=swap_kind)
    inflation.inflationIndices = [base_spec]
    if swap_kind == _SWAP_KIND_YEAR_ON_YEAR:
        if _yoy_mode(index) == "derived":
            # CPI levels: the zero index keeps the level fixings and the swap and
            # curve reference the YoY index derived from it.
            base_spec.kind = InflationCurveKind.ZeroInflation
            inflation.inflationIndices.append(_derived_yoy_index(base_spec))
        else:
            base_spec.kind = InflationCurveKind.YoYInflation
    if resolved.inflation_curve is not None:
        inflation.inflationCurves = [
            translate_inflation_curve(
                resolved.inflation_curve,
                quote_map,
                swap_kind=swap_kind,
                index_id=index_id,
                discount_curve_id=nominal_id,
                nominal_curve_id=nominal_id,
                default_reference_date=resolved.as_of,
                missing_quotes=missing_quotes,
            )
        ]
    return inflation


def _curve_content(curve: ResolvedCurveLike) -> tuple[object, ...]:
    return (
        curve.reference_date,
        curve.day_counter,
        repr(list(curve.points)),
        repr(sorted((k, repr(v)) for k, v in dict(curve.body or {}).items() if k != "role")),
    )


def _dedup_curves(curves: Sequence[ResolvedCurveLike]) -> list[ResolvedCurveLike]:
    """Collapse repeated curves; reject two different curves under one id.

    The engine rejects duplicate ids in ``rates.curves``. The same curve can
    legitimately appear twice (one curve serving two roles, a curve set
    repeating a ref): those collapse into one. Two *different* curves that
    resolve to the same engine id (two inline curves sharing a ``name``) would
    silently lose one of them, so that is a 422 naming the id.
    """

    seen: dict[str, ResolvedCurveLike] = {}
    out: list[ResolvedCurveLike] = []
    for curve in curves:
        curve_id = resolved_curve_id(curve)
        first = seen.get(curve_id)
        if first is not None:
            if _curve_content(first) != _curve_content(curve):
                raise CurveTranslationError(
                    f"Two different curves resolve to the same id {curve_id!r} (inline "
                    "curves are identified by their name): give each curve a distinct name.",
                    details=[{"curve": curve_id, "rule": "duplicate_curve_id"}],
                )
            continue
        seen[curve_id] = curve
        out.append(curve)
    return out


# ---------------------------------------------------------------------------
# FX spot translation (engine 0.9.0 ``Pricing.fx.spots[]``)
# ---------------------------------------------------------------------------

_ISO_CURRENCY_LEN: Final[int] = 3


def resolved_fx_spot_id(spot: ResolvedFxSpotLike) -> str:
    """Derive the stable engine-facing FX-spot id from a resolved entity.

    The ``app.fx_spots`` UUID as text when the spot came from a row, else the
    inline name — the same rule curves / indices follow, so the FX helpers'
    ``fx_spot`` and the FX forward's ``fx_spot`` reference it consistently.
    """

    return str(spot.id) if spot.id is not None else spot.name


def _is_iso_currency(value: object) -> bool:
    return (
        isinstance(value, str)
        and len(value) == _ISO_CURRENCY_LEN
        and value.isascii()
        and value.isalpha()
        and value.isupper()
    )


def _fx_spot_conventions(
    spot: ResolvedFxSpotLike,
    reject: Callable[[str, str], FxSpotTranslationError],
) -> tuple[list[int], int]:
    """Validate + map the spot's joint calendars and business-day convention."""

    calendars: list[int] = []
    for raw_calendar in spot.settlement_calendars:
        member = getattr(Calendar, raw_calendar, None) if isinstance(raw_calendar, str) else None
        if not isinstance(member, int):
            raise reject(
                f"settlement_calendars entry {raw_calendar!r} is not a known calendar.",
                "settlement_calendars",
            )
        calendars.append(member)
    if not calendars:
        raise reject(
            "settlement_calendars must name at least one calendar.", "settlement_calendars"
        )
    bdc = getattr(BusinessDayConvention, spot.business_day_convention, None)
    if not isinstance(bdc, int):
        raise reject(
            f"business_day_convention {spot.business_day_convention!r} is not a known convention.",
            "business_day_convention",
        )
    return calendars, bdc


def _build_fx_market_data(
    resolved: ResolvedMarketData,
    quote_map: Mapping[str, float],
    missing_quotes: list[str],
) -> FxMarketDataT:
    """``Pricing.fx`` from the resolved FX spots (engine 0.9.0+)."""

    fx = FxMarketDataT()
    fx.spots = [
        translate_fx_spot(spot, quote_map, missing_quotes=missing_quotes)
        for spot in resolved.fx_spots
    ]
    return fx


@_scoped(FxSpotTranslationError, "FX spot", "fx_spot")
def translate_fx_spot(
    spot: ResolvedFxSpotLike,
    quote_map: Mapping[str, float],
    *,
    missing_quotes: list[str],
) -> FxSpotSpecT:
    """Translate one resolved FX spot → a faithful ``FxSpotSpec``.

    The rate is the inline ``rate`` or the MD-resolved ``quote_id`` value
    (substituted here; the engine never sees the id; a miss
    joins ``missing_quotes`` for the batched :class:`QuoteResolutionError`).
    The pair / lag / calendars / convention are validated against the engine's
    own rejection list pre-flight (:class:`FxSpotTranslationError` → 422).
    """

    spot_id = resolved_fx_spot_id(spot)

    def _reject(reason: str, field_name: str) -> FxSpotTranslationError:
        return FxSpotTranslationError(
            f"FX spot {spot_id}: {reason}",
            details=[{"fx_spot": spot_id, "field": field_name}],
        )

    for field_name, value in (
        ("base_currency", spot.base_currency),
        ("quote_currency", spot.quote_currency),
    ):
        if not _is_iso_currency(value):
            raise _reject(
                f"{field_name} must be a three-letter uppercase ISO code (got {value!r}).",
                field_name,
            )
    if spot.base_currency == spot.quote_currency:
        raise _reject("base_currency and quote_currency must differ.", "quote_currency")
    has_rate = spot.rate is not None
    has_quote = isinstance(spot.quote_id, str) and bool(spot.quote_id)
    if has_rate == has_quote:
        raise _reject("exactly one of ``rate`` / ``quote_id`` must be given.", "rate")
    if spot.spot_days < 0:
        raise _reject("spot_days must be >= 0.", "spot_days")
    calendars, bdc = _fx_spot_conventions(spot, _reject)

    spec = FxSpotSpecT()
    spec.id = spot_id
    spec.baseCurrency = spot.base_currency
    spec.quoteCurrency = spot.quote_currency
    if has_rate:
        rate = float(spot.rate if spot.rate is not None else 0.0)
        if not isfinite(rate) or rate <= 0.0:
            raise _reject(f"rate must be a positive finite number (got {rate!r}).", "rate")
        spec.rate = rate
    else:
        quote_id = str(spot.quote_id)
        if quote_id in quote_map:
            spec.rate = float(quote_map[quote_id])
        else:
            missing_quotes.append(quote_id)
    spec.spotDays = int(spot.spot_days)
    spec.settlementCalendars = calendars
    spec.businessDayConvention = bdc
    return spec


def _default_model_specs(resolved: ResolvedMarketData) -> list[Any]:
    """The pure-config models a product's ``Pricing`` carries alongside resolved ones.

    * The cds model (MidPoint engine) rides under ``volatility.models`` at the
      default id the per-trade ``PriceCDS.model`` ref points at, the credit
      analogue of the bonds coupon pricer.
    * The equity model (analytic Black-Scholes engine) rides at the default id
      the per-trade ``PriceEquityOption.model`` ref points at; the BlackVol
      surface itself is a resolved entity translated with the vol surfaces.
    """

    specs: list[Any] = []
    if resolved.credit_curve is not None:
        specs.append(build_canonical_cds_model(DEFAULT_CDS_MODEL_ID))
    if resolved.spot is not None:
        specs.append(build_canonical_equity_model(DEFAULT_EQUITY_MODEL_ID))
    return specs


def _resolve_helper_deps(
    term_structures: Sequence[TermStructureT], curves: Sequence[ResolvedCurveLike]
) -> None:
    """Point every helper ``deps`` curve reference at a curve of this request.

    A reference may use the curve's engine id, its stored id or its name; it
    is rewritten to the engine id. A reference to a curve that is not in the
    request is a 422 (the engine cannot bootstrap against a missing curve).
    """

    aliases: dict[str, str] = {}
    for curve in curves:
        engine_id = resolved_curve_id(curve)
        aliases[engine_id] = engine_id
        aliases.setdefault(curve.name, engine_id)
        if curve.id is not None:
            aliases[str(curve.id)] = engine_id
    for ts in term_structures:
        for index, wrapper in enumerate(ts.points or []):
            deps = getattr(wrapper.point, "deps", None)
            if deps is None:
                continue
            for attr, field_name in (
                ("discountCurve", "deps.discount_curve"),
                ("projectionCurve", "deps.projection_curve"),
            ):
                ref = getattr(deps, attr)
                if ref is None:
                    continue
                target = aliases.get(str(ref.id))
                if target is None:
                    raise CurveTranslationError(
                        f"Curve {ts.id!r} point {index}: {field_name} references curve "
                        f"{ref.id!r}, which is not part of this request; add it to the "
                        "request's curves.",
                        details=[
                            {
                                "curve": str(ts.id),
                                "point_index": index,
                                "field": field_name,
                                "value": str(ref.id),
                            }
                        ],
                    )
                if target == str(ts.id):
                    raise CurveTranslationError(
                        f"Curve {ts.id!r} point {index}: {field_name} references the curve "
                        "being bootstrapped.",
                        details=[{"curve": str(ts.id), "point_index": index, "field": field_name}],
                    )
                ref.id = target


MAX_CURVES_PER_REQUEST: Final[int] = 32
MAX_POINTS_PER_CURVE: Final[int] = 500


def _check_request_size(resolved: ResolvedMarketData) -> None:
    """At least one curve; bounded curve and point counts (a request cannot grow without limit)."""

    if not resolved.curves:
        raise CurveTranslationError(
            "No resolved curves to translate into the engine request.",
            details=[{"resolved_curve_count": 0}],
        )
    if len(resolved.curves) > MAX_CURVES_PER_REQUEST:
        raise CurveTranslationError(
            f"{len(resolved.curves)} curves in one request; at most {MAX_CURVES_PER_REQUEST}.",
            details=[{"rule": "too_many_curves", "limit": MAX_CURVES_PER_REQUEST}],
        )
    for curve in resolved.curves:
        if len(curve.points) > MAX_POINTS_PER_CURVE:
            raise CurveTranslationError(
                f"Curve {curve.name!r} has {len(curve.points)} points; at most "
                f"{MAX_POINTS_PER_CURVE}.",
                details=[
                    {"curve": curve.name, "rule": "too_many_points", "limit": MAX_POINTS_PER_CURVE}
                ],
            )


def build_pricing_from_resolved(
    resolved: ResolvedMarketData,
    *,
    bond_pricing_details: bool = False,
    include_coupon_pricer: bool = False,
    inflation_swap_kind: str | None = None,
    supplied_swap_index_ids: frozenset[str] = frozenset(),
) -> PricingT:
    """Build the engine's ``Pricing`` graph faithfully from resolved inputs.

    ``supplied_swap_index_ids``: swap indices the caller attaches to
    ``rates.swapIndices`` itself (the vol-tools routes take explicit defs);
    the translator does not auto-register those ids.

    The shared surface: ``rates.curves`` from the resolved curves with quote
    substitution and resolved-id honoring. ``rates.indices`` carries the
    trade's index, the explicit indices and every standard index a curve
    helper references (:func:`build_index_registry`). For swaptions: when
    ``resolved.vol_surfaces`` / ``resolved.models`` are present they are
    translated into :class:`VolatilityMarketData` (vol surfaces + models).
    For cds: when ``resolved.credit_curve`` is present it is translated into
    :class:`CreditMarketData` (flat-hazard or inline par-spread bootstrap)
    and the default MidPoint cds model is added under ``volatility.models``.
    For equity options: when ``resolved.spot`` is present the underlier
    spot is emitted under ``Pricing.quotes`` (faithful value), the BlackVol
    surface rides under ``volatility.volSurfaces``, the default analytic
    Black-Scholes equity model under ``volatility.models``, and the
    :class:`EquityUnderlyingSpec` (resolved spot / dividend ids) under
    :class:`EquityMarketData`. For inflation swaps: when
    ``resolved.inflation_index`` is present the resolved index +
    inflation curve are translated into :class:`InflationMarketData`
    (``InflationIndexSpec`` + ``InflationCurveSpec``) — the index body
    consumed verbatim, the inflation-curve helpers quote-substituted,
    and the per-trade / cross-spec references honouring the resolved ids;
    ``inflation_swap_kind`` (read off ``shared_inputs`` by engine_io)
    selects the ZCIIS vs YYIIS helper / curve kind.

    The keyword options carry the per-product ``PricingOptions`` levers and the
    floating-bond coupon pricer. ``include_coupon_pricer`` adds the
    default zero-vol Black-Ibor coupon pricer under ``rates.couponPricers`` — it
    is pure config the engine's floating-bond pricer requires, not a discarded
    resolved input (a vol-surface-derived pricer is a later plan's scope), so it
    survives as a default. ``inflation_swap_kind`` selects the inflation
    helper kind (``"zero_coupon"`` default / ``"year_on_year"``) and only matters
    when ``resolved.inflation_index`` is present. Products that need none of these
    (swap_ir / swaption) leave the options at their defaults, so their ``Pricing``
    graph is unchanged.

    Raises a neutral :class:`TranslationError` subclass on any faithful-
    translation failure (the caller maps it to the product's 422); never falls
    back to a canonical fixture for a resolvable input.
    """

    _check_request_size(resolved)

    quote_map: dict[str, float] = {q.canonical_id: float(q.value) for q in resolved.quotes}
    missing_quotes: list[str] = []

    pricing = PricingT()
    pricing.asOfDate = resolved.as_of
    pricing.settlementDate = resolved.as_of

    rates = RatesMarketDataT()
    rates.indices = _build_rates_indices(resolved)
    rates.curves = [
        translate_curve(
            curve,
            quote_map,
            default_reference_date=resolved.as_of,
            missing_quotes=missing_quotes,
        )
        for curve in _dedup_curves(resolved.curves)
    ]
    _resolve_helper_deps(rates.curves, _dedup_curves(resolved.curves))
    if include_coupon_pricer:
        rates.couponPricers = [build_canonical_coupon_pricer()]
    pricing.rates = rates

    # The underlier spot under Pricing.quotes (equity_options). The value is
    # the inline spot or the MD-resolved one; a spot quote miss joins the
    # same ``missing_quotes`` batch so one QuoteResolutionError covers curve /
    # surface / spot misses together. Spot presence is the equity discriminator.
    if resolved.spot is not None:
        pricing.quotes = [
            translate_spot_quote(resolved.spot, quote_map, missing_quotes=missing_quotes)
        ]

    # FX spots under Pricing.fx (engine 0.9.0+). Left ABSENT when none were
    # resolved so every pre-FX product's wire is byte-identical; an FX spot
    # ``quote_id`` miss joins the same ``missing_quotes`` batch.
    if resolved.fx_spots:
        pricing.fx = _build_fx_market_data(resolved, quote_map, missing_quotes)

    # Credit curve under CreditMarketData (cds). Built faithfully from the
    # resolved hazard inputs (flat or inline par-spread bootstrap), never the
    # canonical 2 % / 40 % fixture. Credit curves bypass MD,
    # so the build does not touch ``missing_quotes``.
    if resolved.credit_curve is not None:
        credit = CreditMarketDataT()
        credit.creditCurves = [
            translate_credit_curve(resolved.credit_curve, default_reference_date=resolved.as_of)
        ]
        pricing.credit = credit

    # Inflation index + curve under InflationMarketData (swaps_inflation).
    # The index body is consumed verbatim; the inflation curve's helper
    # quote misses join the same ``missing_quotes`` batch so one
    # QuoteResolutionError covers curve + inflation-curve misses together.
    # The ZCIIS-vs-YYIIS helper / kind is selected by ``inflation_swap_kind``
    # (read off ``shared_inputs`` by engine_io) — never carried in
    # ``ResolvedMarketData``. Index presence is the inflation discriminator.
    if resolved.inflation_index is not None:
        pricing.inflation = _build_inflation_market_data(
            resolved,
            quote_map,
            swap_kind=inflation_swap_kind or _SWAP_KIND_ZERO_COUPON,
            missing_quotes=missing_quotes,
        )

    # Vol surfaces + models under VolatilityMarketData. The vol-surface
    # quote misses are collected into the same ``missing_quotes`` list so a
    # single QuoteResolutionError batches the curve and surface misses.
    vol_surface_specs = [
        translate_vol_surface(
            vol_surface,
            quote_map,
            default_reference_date=resolved.as_of,
            missing_quotes=missing_quotes,
        )
        for vol_surface in resolved.vol_surfaces
    ]
    model_specs = [translate_model(model) for model in resolved.models]
    model_specs.extend(_default_model_specs(resolved))

    if missing_quotes:
        # De-dup while preserving first-seen order for a stable 422 detail list.
        raise QuoteResolutionError(list(dict.fromkeys(missing_quotes)))

    # Smile-cube / SABR swaption surfaces need their swap index in
    # ``rates.swapIndices`` (the engine builds the per-node ATM forwards on it).
    # Constant / ATM-matrix surfaces add nothing, so their wire is unchanged.
    swap_indices = swap_indices_for_vol_surfaces(
        vol_surface_specs,
        float_index_id=resolved.forwarding_index_id if resolved.index is not None else None,
        overnight=forwarding_index_is_overnight(resolved) if resolved.index is not None else False,
        supplied_ids=supplied_swap_index_ids,
        model_specs=model_specs,
    )
    if swap_indices:
        rates.swapIndices = swap_indices
        _register_swap_index_float_indices(rates, swap_indices)

    if vol_surface_specs or model_specs:
        volatility = VolatilityMarketDataT()
        if vol_surface_specs:
            volatility.volSurfaces = vol_surface_specs
        if model_specs:
            volatility.models = model_specs
        pricing.volatility = volatility

    # The equity underlier under EquityMarketData (equity_options). The
    # underlier id / spot-quote id honour the resolved spot and the dividend-curve
    # ref honours the resolved dividend curve id, never the canonical
    # underlier / dividend ids.
    if resolved.spot is not None:
        equity = EquityMarketDataT()
        equity.equityUnderlyings = [_build_equity_underlying(resolved)]
        pricing.equity = equity

    options = PricingOptionsT()
    options.bondPricingDetails = bond_pricing_details
    options.bondPricingFlows = False
    # Swaption diagnostics ride on the same flag the canonical builder set when a
    # swaption vol surface is present (preserves the decode surface). Keyed on the
    # SwaptionVolSpec kind so an equity BlackVolSpec surface does not flip it
    # (the canonical equity builder left it False).
    options.swaptionPricingDetails = any(
        vs.kind == "SwaptionVolSpec" for vs in resolved.vol_surfaces
    )
    pricing.options = options
    return pricing


__all__ = [
    "DEFAULT_CDS_MODEL_ID",
    "DEFAULT_EQUITY_MODEL_ID",
    "DEFAULT_EQUITY_SPOT_QUOTE_ID",
    "DEFAULT_EQUITY_UNDERLYING_ID",
    "DEFAULT_FORWARDING_INDEX_ID",
    "DEFAULT_SWAP_INDEX_ID",
    "CreditCurveInvariantError",
    "CreditCurveTranslationError",
    "CurveRole",
    "CurveTranslationError",
    "FxSpotTranslationError",
    "IndexRegistrationError",
    "InflationIndexTranslationError",
    "QuoteResolutionError",
    "ResolvedMarketData",
    "SpotTranslationError",
    "TranslationError",
    "UnknownHelperKindError",
    "UnknownVolSurfaceKindError",
    "VolSurfaceTranslationError",
    "build_pricing_from_resolved",
    "dividend_curve_id",
    "float_leg_frequency",
    "forwarding_index_currency",
    "forwarding_index_is_overnight",
    "resolved_credit_curve_id",
    "resolved_curve_id",
    "resolved_fx_spot_id",
    "resolved_index_id",
    "resolved_inflation_index_id",
    "resolved_model_id",
    "resolved_spot_quote_id",
    "resolved_underlier_id",
    "resolved_vol_surface_id",
    "swap_indices_for_vol_surfaces",
    "translate_credit_curve",
    "translate_curve",
    "translate_fx_spot",
    "translate_index",
    "translate_inflation_curve",
    "translate_inflation_index",
    "translate_spot_quote",
]
