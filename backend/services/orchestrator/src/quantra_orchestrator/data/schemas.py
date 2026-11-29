"""Pydantic v2 request / response models for the orchestrator data layer.

Two layers:

1. **Generic envelopes.** ``ListPage`` (paged list response) and
   ``EntityTimestamps`` (the trigger-maintained fields every named
   entity carries) are shared across all entities.
2. **Per-entity schemas.** ``CreateXxx`` / ``UpdateXxx`` / ``XxxResponse``
   models, one set per table. The JSONB columns are typed as
   ``dict[str, Any]`` (or ``list`` for ``curves.points``) — the database
   accepts any JSON object / array; per-product code owns the
   inner-shape tightening where query shapes are known.

``model_config["from_attributes"] = True`` is not used: the repository
returns ``dict[str, Any]`` rows directly so we hand the dict to
``Model.model_validate(...)``.
"""

from __future__ import annotations

from datetime import date, datetime
from typing import Annotated, Any, Generic, Literal, Self, TypeVar
from uuid import UUID

from pydantic import (
    AliasChoices,
    BaseModel,
    ConfigDict,
    Field,
    field_validator,
    model_serializer,
    model_validator,
)

from quantra_orchestrator.data.validators import (
    MAX_NAME_LENGTH,
    EntityName,
    FiniteFloat,
    JsonObject,
    JsonObjectList,
    Text,
    reject_nulls,
)

# Generic type parameter for the ``ListPage`` envelope. Declared with the
# classic ``TypeVar`` + ``Generic[T]`` spelling rather than the PEP-695
# ``class ListPage[T]`` form: some compilers and tools materialise a PEP-695
# type parameter as a real ``T = T`` entry in the class namespace, which
# pydantic v2 then rejects as a "non-annotated attribute" field. The two spellings are semantically
# identical for pydantic/FastAPI (same generic model, same OpenAPI); this
# purely syntactic change moves no request/response shape and no pricing
# number.
T = TypeVar("T")

# ---------------------------------------------------------------------------
# Generic envelopes
# ---------------------------------------------------------------------------


class PageMeta(BaseModel):
    """Pagination metadata co-rendered with every list response.

    Offset pagination. ``has_more`` is computed by the route
    handler as ``len(items) == limit``; clients can re-issue with
    ``offset += limit`` until ``has_more`` is False.
    """

    model_config = ConfigDict(extra="forbid")

    limit: int = Field(description="Maximum items in this page.")
    offset: int = Field(description="Zero-based index of the first item in this page.")
    has_more: bool = Field(
        description=(
            "True when the page returned exactly ``limit`` items. False is "
            "a definitive 'no more rows' signal; True is a heuristic — "
            "the next page may still be empty if the last page exactly "
            "filled."
        ),
    )


class CountedPageMeta(PageMeta):
    """Page metadata of the lists that count their rows (trades, positions, search)."""

    total: int = Field(
        description=(
            "Rows matching the filters. Exact up to 100,000; from there "
            "``total_exact`` is false and ``total`` is a lower bound."
        ),
    )
    total_exact: bool = Field(description="False when ``total`` is a lower bound.")


class ListPage(BaseModel, Generic[T]):  # noqa: UP046 — see the T = TypeVar note above
    """Page envelope for list endpoints.

    Generic so per-entity routers can declare ``ListPage[CurveResponse]``
    and FastAPI emits the right schema in OpenAPI. Uses the classic
    ``Generic[T]`` spelling (see the ``T = TypeVar(...)`` note above).
    """

    model_config = ConfigDict(extra="forbid")

    items: list[T]
    page: PageMeta


class EntityTimestamps(BaseModel):
    """The trigger-maintained / soft-delete fields the named-entity template carries.

    ``version`` is the entity's latest audit-trail ``version_no`` (the value
    to send back in ``If-Match`` for an optimistic-concurrency write; also
    returned as the ``ETag`` header on single-entity responses).
    """

    model_config = ConfigDict(extra="forbid")

    created_at: datetime
    updated_at: datetime
    deleted_at: datetime | None = None
    version: int | None = Field(
        default=None,
        description="Latest audit-trail version number of this entity.",
    )


# ---------------------------------------------------------------------------
# indices
# ---------------------------------------------------------------------------

# `indices.kind` CHECK list from 0003_curves_and_indices migration.
IndexKind = Literal["IBOR", "Overnight", "Inflation"]


_INDEX_BODY_DESCRIPTION = (
    "Index conventions (``tenor``, ``fixing_days``, ``business_day_convention``, ...) "
    "and past fixings. ``fixings: [{date, value}]`` lists fixings by hand (decimal "
    "rates). ``fixings_source: {kind: 'series', quote_id, unit?: 'percent'|'decimal', "
    "lag_days?: 0}`` reads them from a market-data series up to the pricing date "
    "(``FIXINGS_LOOKBACK_DAYS`` back, default 730 days); a manual fixing overrides the "
    "series on its date. The series must exist (422 ``fixings_series_not_found``); a "
    "malformed source is 422 ``fixings_source_invalid``. See docs/market-data.md, "
    "'Index fixings'."
)


class IndexCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: EntityName
    kind: IndexKind = Field(description="One of 'IBOR' / 'Overnight' / 'Inflation'.")
    currency: Text | None = None
    calendar: Text | None = None
    day_counter: Text | None = None
    body: JsonObject = Field(default_factory=dict, description=_INDEX_BODY_DESCRIPTION)


class IndexUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    @model_validator(mode="before")
    @classmethod
    def _no_nulls(cls, data: Any) -> Any:  # noqa: ANN401 -- raw input
        return reject_nulls(data, ("name", "kind", "body"))

    name: EntityName | None = None
    kind: IndexKind | None = None
    currency: Text | None = None
    calendar: Text | None = None
    day_counter: Text | None = None
    body: JsonObject | None = Field(default=None, description=_INDEX_BODY_DESCRIPTION)


class IndexResponse(EntityTimestamps):
    id: UUID
    name: str
    kind: IndexKind
    currency: Text | None = None
    calendar: Text | None = None
    day_counter: Text | None = None
    body: dict[str, Any]


# ---------------------------------------------------------------------------
# curves
# ---------------------------------------------------------------------------


class CurveCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: EntityName
    currency: Text | None = None
    day_counter: Text | None = None
    helper_kind: Text | None = None
    reference_date: date | None = None
    points: JsonObjectList = Field(default_factory=list)
    body: JsonObject = Field(default_factory=dict)


class CurveUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    @model_validator(mode="before")
    @classmethod
    def _no_nulls(cls, data: Any) -> Any:  # noqa: ANN401 -- raw input
        return reject_nulls(data, ("name", "points", "body"))

    name: EntityName | None = None
    currency: Text | None = None
    day_counter: Text | None = None
    helper_kind: Text | None = None
    reference_date: date | None = None
    points: JsonObjectList | None = None
    body: JsonObject | None = None


class CurveResponse(EntityTimestamps):
    id: UUID
    name: str
    currency: Text | None = None
    day_counter: Text | None = None
    helper_kind: Text | None = None
    reference_date: date | None = None
    points: list[dict[str, Any]]
    body: dict[str, Any]


# ---------------------------------------------------------------------------
# curve_sets
# ---------------------------------------------------------------------------


class CurveSetCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: EntityName
    currency: Text | None = None
    body: JsonObject = Field(default_factory=dict)


class CurveSetUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    @model_validator(mode="before")
    @classmethod
    def _no_nulls(cls, data: Any) -> Any:  # noqa: ANN401 -- raw input
        return reject_nulls(data, ("name", "body"))

    name: EntityName | None = None
    currency: Text | None = None
    body: JsonObject | None = None


class CurveSetResponse(EntityTimestamps):
    id: UUID
    name: str
    currency: Text | None = None
    body: dict[str, Any]


# ---------------------------------------------------------------------------
# credit_curves
# ---------------------------------------------------------------------------

# `credit_curves.source` CHECK list from 0003.
CreditCurveSource = Literal["flat", "manual", "quote_book"]


def _check_four_decimals(value: float) -> float:
    # The column is NUMERIC(6,4): a value with more precision would be
    # rounded silently on write, so refuse it instead.
    if round(value, 4) != value:
        msg = "recovery_rate is stored with 4 decimal places; round it first"
        raise ValueError(msg)
    return value


class CreditCurveCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: EntityName
    reference_entity: Text | None = None
    currency: Text | None = None
    seniority: Text | None = None
    source: CreditCurveSource
    recovery_rate: FiniteFloat = Field(
        ge=0, le=1, description="Fraction in [0, 1]; stored with 4 decimal places."
    )

    @field_validator("recovery_rate")
    @classmethod
    def _four_decimals(cls, value: float) -> float:
        return _check_four_decimals(value)

    body: JsonObject = Field(default_factory=dict)


class CreditCurveUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    @model_validator(mode="before")
    @classmethod
    def _no_nulls(cls, data: Any) -> Any:  # noqa: ANN401 -- raw input
        return reject_nulls(data, ("name", "source", "recovery_rate", "body"))

    name: EntityName | None = None
    reference_entity: Text | None = None
    currency: Text | None = None
    seniority: Text | None = None
    source: CreditCurveSource | None = None
    recovery_rate: FiniteFloat | None = Field(default=None, ge=0, le=1)

    @field_validator("recovery_rate")
    @classmethod
    def _four_decimals(cls, value: float | None) -> float | None:
        return None if value is None else _check_four_decimals(value)

    body: JsonObject | None = None


class CreditCurveResponse(EntityTimestamps):
    id: UUID
    name: str
    reference_entity: Text | None = None
    currency: Text | None = None
    seniority: Text | None = None
    source: CreditCurveSource
    recovery_rate: float
    body: dict[str, Any]


# ---------------------------------------------------------------------------
# fx_spots (0015_fx_spots_and_fx_forwards)
# ---------------------------------------------------------------------------


class FxSpotCreate(BaseModel):
    """An FX spot (engine ``FxSpotSpec``): pair, rate XOR MD quote ref, lag, calendars.

    ``rate`` is the market spot (quote units per base unit, delivery on the
    spot date); ``quote_id`` is the MD canonical id resolved server-side at
    pricing time (the ECB reference-rate ingest writes
    ``EUR.FX.ECB.<PAIR>.1D.SPOT``, e.g. ``EUR.FX.ECB.EURUSD.1D.SPOT``).
    Exactly one of the two. ``spot_days`` / ``settlement_calendars`` /
    ``business_day_convention`` are the pair's own conventions — the engine
    keeps no convention table, so they are required here too.
    """

    model_config = ConfigDict(extra="forbid")

    name: EntityName
    base_currency: str = Field(pattern=r"^[A-Z]{3}$")
    quote_currency: str = Field(pattern=r"^[A-Z]{3}$")
    rate: FiniteFloat | None = Field(default=None, gt=0)
    quote_id: Text | None = Field(default=None, min_length=1, max_length=200)
    spot_days: int = Field(ge=0, le=30)
    settlement_calendars: list[Text] = Field(min_length=1)
    business_day_convention: Text = Field(min_length=1)
    body: JsonObject = Field(default_factory=dict)

    @model_validator(mode="after")
    def _rate_xor_quote_id(self) -> Self:
        if (self.rate is None) == (self.quote_id is None):
            msg = "Exactly one of ``rate`` / ``quote_id`` must be set."
            raise ValueError(msg)
        if self.base_currency == self.quote_currency:
            msg = "``base_currency`` and ``quote_currency`` must differ."
            raise ValueError(msg)
        return self


class FxSpotUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    @model_validator(mode="before")
    @classmethod
    def _no_nulls(cls, data: Any) -> Any:  # noqa: ANN401 -- raw input
        return reject_nulls(
            data,
            (
                "name",
                "base_currency",
                "quote_currency",
                "spot_days",
                "settlement_calendars",
                "business_day_convention",
                "body",
            ),
        )

    name: EntityName | None = None
    base_currency: str | None = Field(default=None, pattern=r"^[A-Z]{3}$")
    quote_currency: str | None = Field(default=None, pattern=r"^[A-Z]{3}$")
    rate: FiniteFloat | None = Field(default=None, gt=0)
    quote_id: Text | None = Field(default=None, min_length=1, max_length=200)
    spot_days: int | None = Field(default=None, ge=0, le=30)
    settlement_calendars: list[Text] | None = Field(default=None, min_length=1)
    business_day_convention: Text | None = Field(default=None, min_length=1)
    body: JsonObject | None = None


class FxSpotResponse(EntityTimestamps):
    id: UUID
    name: str
    base_currency: str
    quote_currency: str
    rate: float | None
    quote_id: str | None
    spot_days: int
    settlement_calendars: list[str]
    business_day_convention: str
    body: dict[str, Any]


# ---------------------------------------------------------------------------
# snapshots
# ---------------------------------------------------------------------------


class SnapshotCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: EntityName
    as_of: date
    description: Text | None = None
    content: JsonObject = Field(default_factory=dict)


class SnapshotUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    @model_validator(mode="before")
    @classmethod
    def _no_nulls(cls, data: Any) -> Any:  # noqa: ANN401 -- raw input
        return reject_nulls(data, ("name", "as_of", "content"))

    name: EntityName | None = None
    as_of: date | None = None
    description: Text | None = None
    content: JsonObject | None = None


class SnapshotResponse(EntityTimestamps):
    id: UUID
    name: str
    as_of: date
    description: Text | None = None
    content: dict[str, Any]


# ---------------------------------------------------------------------------
# vol_surfaces
# ---------------------------------------------------------------------------

# `vol_surfaces.kind` CHECK list from 0005 + 0016.
VolSurfaceKind = Literal[
    "SwaptionVolSpec", "OptionletVolSpec", "BlackVolSpec", "SviVolSpec", "SsviVolSpec"
]


GRID_DEFAULT_SURFACE_INTERPOLATOR = "CubicStrikeLinearTime"
"""What engine >= 0.16.11 reads for a ``BlackVolSpec`` grid without
``surface_interpolator`` (it was ``Bilinear`` before 0.16.11)."""


def pin_grid_interpolator(kind: str | None, payload: dict[str, Any]) -> dict[str, Any]:
    """Store the interpolator of a new equity strike x expiry grid explicitly.

    Engine 0.16.11 changed the default reading of a ``BlackVolSpec`` grid
    (``base.shape`` ``SmileCube3D``) without ``surface_interpolator`` from
    ``Bilinear`` to ``CubicStrikeLinearTime``. A grid saved from 0.7.11 on
    carries the value it is read with, so the stored object says how it prices
    whatever the engine's default. A payload that names an interpolator, or
    the legacy ``expiry_interpolator`` / ``strike_interpolator`` pair
    ``LogCubic`` (which selects ``Bicubic``), is stored as given.
    """

    if kind != "BlackVolSpec":
        return payload
    base = payload.get("base")
    if not isinstance(base, dict) or base.get("shape") != "SmileCube3D":
        return payload
    if "surface_interpolator" in payload:
        return payload
    if (
        payload.get("expiry_interpolator") == "LogCubic"
        and payload.get("strike_interpolator") == "LogCubic"
    ):
        return payload
    return {**payload, "surface_interpolator": GRID_DEFAULT_SURFACE_INTERPOLATOR}


class VolSurfaceCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: EntityName
    kind: VolSurfaceKind
    payload: JsonObject = Field(default_factory=dict)

    @model_validator(mode="after")
    def _pin_interpolator(self) -> Self:
        self.payload = pin_grid_interpolator(self.kind, self.payload)
        return self


class VolSurfaceUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    @model_validator(mode="before")
    @classmethod
    def _no_nulls(cls, data: Any) -> Any:  # noqa: ANN401 -- raw input
        return reject_nulls(data, ("name", "kind", "payload"))

    name: EntityName | None = None
    kind: VolSurfaceKind | None = None
    payload: JsonObject | None = None

    @model_validator(mode="after")
    def _pin_interpolator(self) -> Self:
        if self.payload is not None:
            self.payload = pin_grid_interpolator(self.kind, self.payload)
        return self


class VolSurfaceResponse(EntityTimestamps):
    id: UUID
    name: str
    kind: VolSurfaceKind
    payload: dict[str, Any]


# ---------------------------------------------------------------------------
# swaption_models
# ---------------------------------------------------------------------------


class SwaptionModelCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: EntityName
    # Default mirrors the DB-side ``server_default = 'HullWhiteLattice'``
    # so a minimal request still validates against the named-entity CHECK.
    kind: Text = Field(default="HullWhiteLattice", min_length=1, max_length=100)
    payload: JsonObject = Field(default_factory=dict)


class SwaptionModelUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    @model_validator(mode="before")
    @classmethod
    def _no_nulls(cls, data: Any) -> Any:  # noqa: ANN401 -- raw input
        return reject_nulls(data, ("name", "kind", "payload"))

    name: EntityName | None = None
    kind: Text | None = Field(default=None, min_length=1, max_length=100)
    payload: JsonObject | None = None


class SwaptionModelResponse(EntityTimestamps):
    id: UUID
    name: str
    kind: str
    payload: dict[str, Any]


# ---------------------------------------------------------------------------
# Product entities (swaps_*, swaptions, bonds_*, cds, equity_options)
# ---------------------------------------------------------------------------


class TradeInfo(BaseModel):
    """Booking identifiers of a trade (all optional)."""

    model_config = ConfigDict(extra="forbid")

    trade_ref: Annotated[Text, Field(max_length=MAX_NAME_LENGTH)] | None = Field(
        default=None, description="The trade's id in the booking system, e.g. IRS-2026-000123."
    )
    external_id: Annotated[Text, Field(max_length=MAX_NAME_LENGTH)] | None = Field(
        default=None, description="An id in another system (front office, confirmation, CUSIP)."
    )
    counterparty: Annotated[Text, Field(max_length=MAX_NAME_LENGTH)] | None = None
    trade_date: date | None = None

    @model_serializer(mode="wrap")
    def _stored(self, handler: Any) -> dict[str, Any]:  # noqa: ANN401 -- pydantic handler
        """Stored as JSON: unset fields left out, the date as ``YYYY-MM-DD``."""

        out: dict[str, Any] = handler(self)
        if isinstance(out.get("trade_date"), date):
            out["trade_date"] = out["trade_date"].isoformat()
        return {k: v for k, v in out.items() if v is not None}


class BookRef(BaseModel):
    """A live book holding a trade."""

    model_config = ConfigDict(extra="forbid")

    id: UUID
    name: str


class TradeSummaryFields(BaseModel):
    """The list-row fields of a trade (written by the database from the trade).

    ``display_name`` is what a list shows (a portal save's display name, else
    ``name``); ``trade_ref`` / ``external_id`` / ``counterparty`` /
    ``trade_date`` come from ``trade_info``; ``currency``, ``notional``,
    ``start``, ``maturity`` and ``summary_line`` from the trade's economics
    (null when the trade does not state them).
    """

    model_config = ConfigDict(extra="forbid")

    display_name: str | None = None
    trade_ref: str | None = None
    external_id: str | None = None
    counterparty: str | None = None
    currency: str | None = None
    notional: float | None = None
    start: date | None = Field(
        default=None,
        validation_alias=AliasChoices("start", "start_date"),
        description="Start (effective / issue) date.",
    )
    maturity: date | None = Field(
        default=None,
        validation_alias=AliasChoices("maturity", "maturity_date"),
        description="Maturity (termination / expiry / delivery) date.",
    )
    trade_date: date | None = None
    summary_line: str | None = Field(
        default=None,
        description="One descriptive line per product, e.g. ``Payer 2.5% vs EURIBOR_6M``.",
    )
    books: list[BookRef] | None = Field(
        default=None,
        description="Live books holding the trade (filled on list responses).",
    )
    book_ids: list[UUID] | None = Field(
        default=None, description="Ids of ``books`` (filled on list responses)."
    )


class TradeSummary(TradeSummaryFields):
    """One trade as a list row (``GET /v1/trades/search``, book positions)."""

    product_kind: str = Field(description="The product table (swaps_ir, cds, ...).")
    id: UUID = Field(description="The row id (a portal save: the trade record).")
    name: str = Field(description="The stored row name (a portal save: its route key).")
    created_at: datetime
    updated_at: datetime
    deleted_at: datetime | None = None


class TradeSearchPage(BaseModel):
    model_config = ConfigDict(extra="forbid")

    items: list[TradeSummary] = Field(default_factory=list)
    page: CountedPageMeta


class ProductCreate(BaseModel):
    """Shared shape for the seven product tables.

    Each product table carries ``id``, ``owner_uid``, ``name``, and a
    single ``request`` JSONB column holding the full pricing request
    payload. Per-product code owns any tightening of the inner shape.
    """

    model_config = ConfigDict(extra="forbid")

    name: EntityName
    request: JsonObject = Field(default_factory=dict)
    trade_info: TradeInfo = Field(default_factory=TradeInfo)


class ProductUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    @model_validator(mode="before")
    @classmethod
    def _no_nulls(cls, data: Any) -> Any:  # noqa: ANN401 -- raw input
        return reject_nulls(data, ("name", "request", "trade_info"))

    name: EntityName | None = None
    request: JsonObject | None = None
    trade_info: TradeInfo | None = None


class ProductResponse(EntityTimestamps, TradeSummaryFields):
    id: UUID
    name: str
    request: dict[str, Any]
    trade_info: dict[str, Any] = Field(default_factory=dict)


# ---------------------------------------------------------------------------
# pricing_history (immutable; read-only via this API)
# ---------------------------------------------------------------------------

# `pricing_history.product_kind` CHECK list from 0007.
PricingHistoryProductKind = str


class PricingHistoryResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: UUID
    product_kind: PricingHistoryProductKind
    product_id: UUID | None = None
    as_of: date | None = None
    trade_entity_type: str | None = Field(
        default=None,
        description=(
            "Entity-versions type key of the saved product this call "
            "priced by reference (equals ``product_kind``); NULL for "
            "inline pricing calls."
        ),
    )
    trade_entity_id: UUID | None = Field(
        default=None,
        description=(
            "Id of the saved product priced by reference (equals "
            "``product_id``); NULL for inline pricing calls."
        ),
    )
    trade_version: int | None = Field(
        default=None,
        description=(
            "The priced entity's head ``version_no`` in the audit trail "
            "(``GET /v1/<entity>/{id}/versions``) at pricing time; NULL "
            "for inline pricing calls."
        ),
    )
    market_snapshot_id: UUID | None = Field(
        default=None,
        description=(
            "The market snapshot the call priced against (curves, surfaces and "
            "quotes read as pinned by it); NULL for a price on the live catalog."
        ),
    )
    run_id: UUID | None = Field(
        default=None,
        description="The valuation run (``/v1/runs``) that wrote the row; NULL outside runs.",
    )
    request: dict[str, Any]
    response: dict[str, Any]
    created_at: datetime


# ---------------------------------------------------------------------------
# entity versions (append-only audit trail — read-only via this API)
# ---------------------------------------------------------------------------

# `entity_versions.change_type` CHECK list from 0013.
EntityVersionChangeType = str  # 'create' | 'amend' | 'delete' | 'restore'


class EntityVersionSummary(BaseModel):
    """One audit-trail entry (metadata only; no snapshot payload)."""

    model_config = ConfigDict(extra="forbid")

    version_no: int = Field(ge=1)
    change_type: EntityVersionChangeType = Field(
        description="One of 'create' / 'amend' / 'delete' / 'restore'.",
    )
    change_reason: str | None = Field(
        default=None,
        description="Optional reason supplied via the X-Change-Reason request header.",
    )
    changed_by_uid: str
    changed_by_email: str | None = None
    changed_at: datetime
    request_id: str | None = Field(
        default=None,
        description="Groups all writes performed by one user action/request.",
    )


class EntityVersionDetail(EntityVersionSummary):
    """One audit-trail entry including the full post-change row snapshot."""

    payload: dict[str, Any] = Field(
        description=(
            "Full row snapshot after the change (for deletes: the row "
            "state at deletion). Clients compute diffs; no server-side "
            "diff is stored."
        ),
    )


class Dependent(BaseModel):
    """One live entity that references another (see ``.../dependents``)."""

    model_config = ConfigDict(extra="forbid")

    entity: str = Field(description="Entity type of the referencing row, e.g. ``curve_set``.")
    id: str = Field(description="Id of the referencing row.")
    name: str = Field(description="Name of the referencing row.")
    match: str = Field(description="``id`` or ``id_or_name`` (indices are also matched by name).")


class DependentList(BaseModel):
    model_config = ConfigDict(extra="forbid")

    items: list[Dependent] = Field(default_factory=list)


class EntityVersionList(BaseModel):
    """Version history for one entity, newest first."""

    model_config = ConfigDict(extra="forbid")

    items: list[EntityVersionSummary] = Field(default_factory=list)


__all__ = [
    "BookRef",
    "CreditCurveCreate",
    "CreditCurveResponse",
    "CreditCurveUpdate",
    "CurveCreate",
    "CurveResponse",
    "CurveSetCreate",
    "CurveSetResponse",
    "CurveSetUpdate",
    "CurveUpdate",
    "Dependent",
    "DependentList",
    "EntityVersionDetail",
    "EntityVersionList",
    "EntityVersionSummary",
    "FxSpotCreate",
    "FxSpotResponse",
    "FxSpotUpdate",
    "IndexCreate",
    "IndexResponse",
    "IndexUpdate",
    "PageMeta",
    "PricingHistoryResponse",
    "ProductCreate",
    "ProductResponse",
    "ProductUpdate",
    "SnapshotCreate",
    "SnapshotResponse",
    "SnapshotUpdate",
    "SwaptionModelCreate",
    "SwaptionModelResponse",
    "SwaptionModelUpdate",
    "TradeInfo",
    "TradeSearchPage",
    "TradeSummary",
    "TradeSummaryFields",
    "VolSurfaceCreate",
    "VolSurfaceResponse",
    "VolSurfaceUpdate",
]
