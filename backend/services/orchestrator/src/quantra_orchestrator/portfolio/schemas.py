"""Request / response models of the portfolio routes (books, positions, snapshots)."""

from __future__ import annotations

import re
from datetime import date, datetime
from typing import Annotated, Any, Literal, Self
from uuid import UUID

from pydantic import AfterValidator, BaseModel, ConfigDict, Field, model_validator

from quantra_orchestrator.data.schemas import (
    CountedPageMeta,
    EntityTimestamps,
    PageMeta,
    TradeSummaryFields,
)
from quantra_orchestrator.data.validators import (
    MAX_NAME_LENGTH,
    EntityName,
    FiniteFloat,
    Text,
    reject_nulls,
)
from quantra_orchestrator.portfolio.kinds import ItemKind, ProductKind

_Date = date  # a field named ``date`` below would shadow the type
_ISO = re.compile(r"^[A-Z]{3}$")


def _iso_currency(value: str) -> str:
    value = value.strip().upper()
    if not _ISO.match(value):
        msg = "must be a three-letter ISO currency code such as EUR"
        raise ValueError(msg)
    return value


Currency = Annotated[str, AfterValidator(_iso_currency)]
ShortText = Annotated[Text, Field(max_length=MAX_NAME_LENGTH)]
LongText = Annotated[Text, Field(max_length=4000)]

# ---------------------------------------------------------------------------
# Books
# ---------------------------------------------------------------------------


class BookCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: EntityName
    parent_book_id: UUID | None = Field(
        default=None, description="The book this one sits under (none: a top-level book)."
    )
    currency: Currency = Field(description="Reporting currency, ISO code.")
    description: LongText | None = None
    eod: bool = Field(
        default=False,
        description="Value this book every evening on the end-of-day snapshot (valuation-eod job).",
    )


class BookUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    @model_validator(mode="before")
    @classmethod
    def _no_nulls(cls, data: Any) -> Any:  # noqa: ANN401 -- raw input
        return reject_nulls(data, ("name", "currency", "eod"))

    name: EntityName | None = None
    parent_book_id: UUID | None = Field(
        default=None, description="Move the book under another one; null makes it top-level."
    )
    currency: Currency | None = None
    description: LongText | None = None
    eod: bool | None = Field(default=None, description="Value this book every evening.")


class BookResponse(EntityTimestamps):
    id: UUID
    name: str
    parent_book_id: UUID | None = None
    currency: str
    description: str | None = None
    eod: bool = Field(default=False, description="Valued every evening on the end-of-day snapshot.")
    position_count: int | None = Field(
        default=None, description="Live positions held directly by this book."
    )
    child_count: int | None = Field(default=None, description="Live books directly under this one.")
    children: list[BookResponse] | None = Field(
        default=None, description="Sub-books (``?tree=true`` listing only)."
    )


class BookPage(BaseModel):
    model_config = ConfigDict(extra="forbid")

    items: list[BookResponse] = Field(default_factory=list)
    page: PageMeta


# ---------------------------------------------------------------------------
# Positions
# ---------------------------------------------------------------------------


class PositionCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    product_kind: ProductKind = Field(description="The product table the trade is stored in.")
    trade_id: UUID = Field(description="Id of a trade of the caller in that table.")
    quantity: FiniteFloat = Field(default=1.0, description="Signed quantity (default 1).")
    external_id: ShortText | None = Field(
        default=None, description="An id in another system (front office, booking)."
    )
    note: LongText | None = None


class PositionUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    @model_validator(mode="before")
    @classmethod
    def _no_nulls(cls, data: Any) -> Any:  # noqa: ANN401 -- raw input
        return reject_nulls(data, ("quantity",))

    quantity: FiniteFloat | None = None
    external_id: ShortText | None = None
    note: LongText | None = None


class PositionsAdd(BaseModel):
    model_config = ConfigDict(extra="forbid")

    positions: list[PositionCreate] = Field(min_length=1, max_length=5000)
    change_reason: Text | None = Field(default=None, max_length=500)


class PositionsRemove(BaseModel):
    model_config = ConfigDict(extra="forbid")

    position_ids: list[UUID] = Field(min_length=1, max_length=5000)


class PositionResponse(EntityTimestamps):
    id: UUID
    book_id: UUID
    product_kind: str
    trade_id: UUID
    quantity: float
    external_id: str | None = None
    note: str | None = None
    trade_name: str | None = Field(
        default=None, description="Name of the trade (null when the trade was deleted)."
    )
    book_name: str | None = Field(default=None, description="Name of the book.")
    trade: TradeSummaryFields | None = Field(
        default=None,
        description=(
            "The trade's list-row summary (display name, trade ref, currency, notional, "
            "dates); null when the trade was deleted. Filled by the positions list."
        ),
    )


class PositionPage(BaseModel):
    model_config = ConfigDict(extra="forbid")

    items: list[PositionResponse] = Field(default_factory=list)
    page: PageMeta


class PositionListPage(BaseModel):
    """A page of a book's positions, with the count of the matching ones."""

    model_config = ConfigDict(extra="forbid")

    items: list[PositionResponse] = Field(default_factory=list)
    page: CountedPageMeta


class PositionsRemoved(BaseModel):
    model_config = ConfigDict(extra="forbid")

    removed: int
    position_ids: list[UUID] = Field(default_factory=list)


# ---------------------------------------------------------------------------
# Market snapshots
# ---------------------------------------------------------------------------


class SnapshotItemRef(BaseModel):
    model_config = ConfigDict(extra="forbid")

    kind: ItemKind
    id: UUID
    version: int | None = Field(
        default=None, ge=1, description="Version to pin (default: the current version)."
    )


class MarketSnapshotCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: EntityName
    as_of: date = Field(description="The date the quotes are resolved for.")
    scope: Literal["all"] | None = Field(
        default=None,
        description=(
            "``all``: every live market object of the caller at its current version. "
            "Give either ``scope`` or ``items``."
        ),
    )
    items: list[SnapshotItemRef] | None = Field(
        default=None,
        description=(
            "The market objects to pin. Objects they reference (a curve set's curves, a "
            "basis curve's base, ...) are added at their current version."
        ),
        max_length=5000,
    )
    source: Literal["manual", "auto_eod"] = Field(
        default="manual",
        description="``auto_eod`` is used by the end-of-day job (one per date).",
    )
    note: LongText | None = None
    change_reason: Text | None = Field(default=None, max_length=500)

    @model_validator(mode="after")
    def _scope_or_items(self) -> MarketSnapshotCreate:
        if (self.scope is None) == (self.items is None):
            msg = "Give either scope='all' or an items list (not both, not neither)."
            raise ValueError(msg)
        if self.items is not None and not self.items:
            msg = "items must not be empty."
            raise ValueError(msg)
        return self


class MarketSnapshotUpdate(BaseModel):
    """A frozen snapshot is immutable: only its label fields change."""

    model_config = ConfigDict(extra="forbid")

    @model_validator(mode="before")
    @classmethod
    def _no_nulls(cls, data: Any) -> Any:  # noqa: ANN401 -- raw input
        return reject_nulls(data, ("name",))

    name: EntityName | None = None
    note: LongText | None = None


class SnapshotItem(BaseModel):
    model_config = ConfigDict(extra="forbid")

    kind: str
    id: UUID
    version: int
    name: str | None = Field(default=None, description="Name at the pinned version.")


class SnapshotQuote(BaseModel):
    model_config = ConfigDict(extra="forbid")

    canonical_id: str
    as_of: date
    value: float
    source: str | None = None


class SnapshotFixingSeries(BaseModel):
    model_config = ConfigDict(extra="forbid")

    canonical_id: str
    points: int
    first: date
    last: date


class UnresolvedQuote(BaseModel):
    model_config = ConfigDict(extra="forbid")

    canonical_id: str
    as_of: date
    reason: str


class SnapshotWarning(BaseModel):
    """A market object the snapshot holds whose own date is after the snapshot's ``as_of``:
    pricing with it at the snapshot's date is refused (``pricing_as_of_mismatch``)."""

    model_config = ConfigDict(extra="forbid")

    code: Literal["snapshot_item_after_as_of"]
    kind: str
    id: UUID
    name: str | None = None
    field: str
    date: _Date
    as_of: _Date
    message: str | None = Field(default=None, description="The warning in one sentence.")
    cause: dict[str, Any] | None = Field(
        default=None,
        description=(
            "As a run result's ``error.cause``: ``type`` snapshot_item_after_as_of, "
            "``object_kind``, ``object_id``, ``object_name``, ``date``, ``as_of``."
        ),
    )

    @model_validator(mode="after")
    def _explain(self) -> Self:
        label = self.name or str(self.id)
        if self.message is None:
            self.message = (
                f"{self.kind.replace('_', ' ').capitalize()} {label!r} is dated "
                f"{self.date.isoformat()} ({self.field}), after the snapshot's date "
                f"{self.as_of.isoformat()}: trades that read it can be refused on this snapshot "
                "(pricing_as_of_mismatch)."
            )
        if self.cause is None:
            self.cause = {
                "type": "snapshot_item_after_as_of",
                "object_kind": self.kind,
                "object_id": str(self.id),
                "object_name": self.name,
                "field": self.field,
                "date": self.date.isoformat(),
                "as_of": self.as_of.isoformat(),
            }
        return self


class MarketSnapshotResponse(EntityTimestamps):
    id: UUID
    name: str
    as_of: date
    status: Literal["building", "frozen"]
    source: Literal["manual", "auto_eod"]
    frozen_at: datetime | None = None
    note: str | None = None
    item_count: int = 0
    quote_count: int = 0
    fixing_count: int = Field(
        default=0,
        description=(
            "Index fixings frozen from market-data series (the indices whose "
            "``body.fixings_source`` names one), ``FIXINGS_LOOKBACK_DAYS`` up to ``as_of``."
        ),
    )
    unresolved_quotes: list[UnresolvedQuote] = Field(
        default_factory=list,
        description=(
            "Quote ids the items reference that market data could not resolve at the "
            "snapshot's date; pricing that reads one fails with the usual quote error."
        ),
    )
    warnings: list[SnapshotWarning] = Field(
        default_factory=list,
        description=(
            "Items whose own date (curve ``reference_date``, commodity ``as_of_date``) is "
            "after the snapshot's ``as_of``: kept, but a price at the snapshot's date that "
            "reads one is refused by the usual as-of checks."
        ),
    )
    items: list[SnapshotItem] | None = Field(
        default=None, description="The pinned objects (single-snapshot reads only)."
    )
    quotes: list[SnapshotQuote] | None = Field(
        default=None, description="The frozen quote values (single-snapshot reads only)."
    )
    fixing_series: list[SnapshotFixingSeries] | None = Field(
        default=None,
        description=(
            "The series whose values were frozen as index fixings, with their count and "
            "date range (single-snapshot reads only)."
        ),
    )


class CoverageMissingItem(BaseModel):
    kind: str
    id: UUID
    name: str | None = None
    positions: int = Field(description="Positions of the book that read this object.")


class SnapshotCoverage(BaseModel):
    """Does the snapshot pin every market object the book's trades read?"""

    model_config = ConfigDict(extra="forbid")

    market_snapshot_id: UUID
    book_id: UUID
    include_sub_books: bool
    positions: int = Field(description="Positions in scope.")
    covered: int = Field(description="Positions whose every market object the snapshot pins.")
    complete: bool
    missing_items: list[CoverageMissingItem] = Field(default_factory=list)


class MarketSnapshotPage(BaseModel):
    model_config = ConfigDict(extra="forbid")

    items: list[MarketSnapshotResponse] = Field(default_factory=list)
    page: PageMeta


class SnapshotItemPage(BaseModel):
    model_config = ConfigDict(extra="forbid")

    items: list[SnapshotItem] = Field(default_factory=list)
    page: PageMeta


class SnapshotQuotePage(BaseModel):
    model_config = ConfigDict(extra="forbid")

    items: list[SnapshotQuote] = Field(default_factory=list)
    page: PageMeta


class RefreezeRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    change_reason: Text | None = Field(default=None, max_length=500)


__all__ = [
    "BookCreate",
    "BookPage",
    "BookResponse",
    "BookUpdate",
    "CoverageMissingItem",
    "MarketSnapshotCreate",
    "MarketSnapshotPage",
    "MarketSnapshotResponse",
    "MarketSnapshotUpdate",
    "PositionCreate",
    "PositionListPage",
    "PositionPage",
    "PositionResponse",
    "PositionUpdate",
    "PositionsAdd",
    "PositionsRemove",
    "PositionsRemoved",
    "RefreezeRequest",
    "SnapshotCoverage",
    "SnapshotItem",
    "SnapshotItemPage",
    "SnapshotItemRef",
    "SnapshotQuote",
    "SnapshotQuotePage",
    "SnapshotWarning",
    "UnresolvedQuote",
]
