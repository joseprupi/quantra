"""Request / response models of the commodity entities and routes.

Three entities (``app.commodity_curves``, ``app.commodity_spot_prices``,
``app.commodity_swaps``) and two routes (``POST /v1/commodity-curves/build``,
``POST /v1/price/swap/commodity``).

The bodies follow the engine's JSON shape of ``/build-commodity-curves`` and
``/price-commodity-swap`` field for field (``contract``, ``months``,
``average_quotes``, ``periods``, ``quantity``, ``price_type`` / ``price``,
...), with three platform changes:

* market references are entity ids: a futures leg names a stored commodity
  curve (``commodity_curve_id``), a spot leg a stored spot price
  (``spot_price_id``), a leg or a multi-period average quote a stored rate
  curve (``discount_curve_id``). An inline request may instead name an inline
  object by its engine id (``contract_id``, ``spot_id``, ``discounting_curve``);
* labels the engine does not have: ``currency`` (required, checked against the
  discount curve's currency) and ``unit`` (free text). No conversion;
* the date the quotes are for (``as_of_date``): a commodity curve and a spot
  price carry explicit dates, so they price only at that date (the platform's
  rule for dated market objects, ``pricing_as_of_mismatch`` otherwise).

Dates inside the JSON columns are ``YYYY-MM-DD`` strings (validated); the
engine reads the same strings. Enum-like fields the engine also validates
(calendars, business-day conventions) are free text here and checked against
the engine schema when the request is built.
"""

from __future__ import annotations

from collections.abc import Sequence
from datetime import date
from typing import Annotated, Any, Literal, NotRequired, Self, TypedDict
from uuid import UUID

from pydantic import (
    AfterValidator,
    BaseModel,
    ConfigDict,
    Field,
    SerializerFunctionWrapHandler,
    model_serializer,
    model_validator,
)
from pydantic_core import PydanticCustomError

from quantra_orchestrator.data.schemas import EntityTimestamps, TradeInfo, TradeSummaryFields
from quantra_orchestrator.data.validators import EntityName, FiniteFloat, Text, reject_nulls
from quantra_orchestrator.portfolio.context import (
    market_snapshot_request_field,
    market_snapshot_response_field,
)

_Date = date  # a field named ``date`` below would shadow the type


def _iso_date(value: str) -> str:
    try:
        return date.fromisoformat(value).isoformat()
    except ValueError:
        msg = f"{value!r} is not a YYYY-MM-DD date"
        raise ValueError(msg) from None


IsoDate = Annotated[
    str,
    AfterValidator(_iso_date),
    Field(json_schema_extra={"format": "date"}, examples=["2026-11-13"]),
]
"""A ``YYYY-MM-DD`` date kept as a string (JSON columns store it as is)."""


def _uuid_text(value: str) -> str:
    return str(UUID(value))


UuidRef = Annotated[
    str,
    AfterValidator(_uuid_text),
    Field(json_schema_extra={"format": "uuid"}),
]
"""An entity id inside a JSON column, kept as text (normalised UUID)."""

MonthCode = Annotated[str, Field(pattern=r"^\d{4}-(0[1-9]|1[0-2])$", examples=["2027-01"])]
"""A delivery month, ``YYYY-MM``."""

CurrencyCode = Annotated[str, Field(pattern=r"^[A-Z]{3}$", examples=["USD"])]
UnitLabel = Annotated[Text, Field(min_length=1, max_length=40, examples=["bbl"])]
EngineId = Annotated[Text, Field(min_length=1, max_length=120)]
QuoteId = Annotated[
    str,
    Field(
        min_length=1,
        max_length=200,
        pattern=r"^\S+$",
        description=(
            "A market-data series (``/v1/market-data/series``) read at the curve's "
            "``as_of_date``; see the naming rule in ``docs/commodities.md``."
        ),
        examples=["USD.COMMOD.SYN_CL.FUT.2027-01.PRICE"],
    ),
]
"""The canonical id of a market-data series a price is linked to."""

CurveInterpolation = Literal[
    "Linear", "LogLinear", "BackwardFlat", "ForwardFlat", "KrugerCubic", "NaturalCubic"
]
CurveRule = Literal["Flat", "Smooth"]
SpotInterpolation = Literal["Linear", "BackwardFlat", "ForwardFlat"]
PeriodFrequency = Literal["Monthly", "Quarterly", "Semiannual", "Annual", "Once"]
QuantityBasis = Literal["PerPeriod", "PerPricingDay"]
PayReceive = Literal["Pay", "Receive"]
PriceType = Literal["CommodityFixedPrice", "FuturesFloatingPrice", "SpotFloatingPrice"]


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid")


# ---------------------------------------------------------------------------
# Futures contract (engine CommodityContractSpec)
# ---------------------------------------------------------------------------


class ContractMonth(_Strict):
    """One delivery month: last trading date and today's price (typed, linked) or none.

    ``price`` (a typed value) XOR ``quote_id`` (a market-data series read at the
    curve's ``as_of_date``); neither = the month is to be built.
    """

    month: MonthCode
    last_trade_date: IsoDate
    price: FiniteFloat | None = Field(
        default=None, description="Today's futures price; absent = to be built (or linked)."
    )
    quote_id: QuoteId | None = Field(
        default=None,
        description="Instead of price: the market-data series holding today's price.",
    )


class ContractFixing(_Strict):
    """A past daily settlement of one contract month."""

    month: MonthCode
    date: IsoDate
    value: FiniteFloat


class CommodityContract(_Strict):
    """A futures contract with its delivery months (engine ``CommodityContractSpec``)."""

    id: EngineId = Field(description="Contract code, e.g. SYN_CL. The engine id of the contract.")
    pricing_calendar: Text = Field(
        min_length=1, description="Calendar of the pricing days (engine Calendar name)."
    )
    pricing_holidays: list[IsoDate] = Field(
        default_factory=list, description="The contract's own non-pricing days."
    )
    months: list[ContractMonth] = Field(min_length=1)
    fixings: list[ContractFixing] = Field(default_factory=list)


# ---------------------------------------------------------------------------
# Periods (engine CommodityPeriods)
# ---------------------------------------------------------------------------


class CommodityPeriod(_Strict):
    start_date: IsoDate
    end_date: IsoDate


class CommodityPeriods(_Strict):
    """Generated (``start_date``, ``end_date``, ``frequency``) or explicit (``periods``)."""

    start_date: IsoDate | None = None
    end_date: IsoDate | None = None
    frequency: PeriodFrequency | None = None
    periods: list[CommodityPeriod] | None = None

    @model_validator(mode="after")
    def _one_form(self) -> Self:
        generated = (self.start_date, self.end_date, self.frequency)
        if self.periods is not None:
            if any(v is not None for v in generated):
                msg = "give either start_date / end_date / frequency or periods, not both"
                raise ValueError(msg)
            if not self.periods:
                msg = "periods must not be empty"
                raise ValueError(msg)
        elif any(v is None for v in generated):
            msg = "generated periods need start_date, end_date and frequency (or give periods)"
            raise ValueError(msg)
        return self


# ---------------------------------------------------------------------------
# Average-price quotes (engine CommodityAverageQuote)
# ---------------------------------------------------------------------------


class _AverageQuoteTerms(_Strict):
    """What a contract and a spot average quote share (periods, payment, discounting)."""

    periods: CommodityPeriods
    quantity_basis: QuantityBasis | None = None
    payment_calendar: Text | None = None
    payment_lag: int | None = Field(default=None, ge=0)
    payment_convention: Text | None = None
    discount_curve_id: UuidRef | None = Field(
        default=None, description="A stored rate curve (``/v1/curves``) discounting the payments."
    )
    discounting_curve: EngineId | None = Field(
        default=None,
        description="Inline requests only: the id of a curve given in the request's ``curves``.",
    )

    @model_validator(mode="after")
    def _one_discount_ref(self) -> Self:
        if self.discount_curve_id is not None and self.discounting_curve is not None:
            msg = "give discount_curve_id or discounting_curve, not both"
            raise ValueError(msg)
        return self


class AverageQuote(_AverageQuoteTerms):
    """An average-price quote: the fixed price of an average swap on the contract.

    With several periods the payment terms, ``quantity_basis`` and a discount
    curve are needed (the engine says which is missing). The discount curve is
    a stored rate curve (``discount_curve_id``); a ``/build`` request with
    inline ``curves`` may name one of them instead (``discounting_curve``).
    """

    price: FiniteFloat | None = Field(
        default=None, description="The quoted average price (give price or quote_id)."
    )
    quote_id: QuoteId | None = Field(
        default=None,
        description="Instead of price: the market-data series holding the quoted average.",
    )
    nearby: int = Field(ge=1)
    roll_days_before_expiry: int = Field(ge=0)
    versus_base: bool = Field(
        default=False,
        description=(
            "Basis curves only (engine 0.17.0-commodities.4): ``price`` is a spread, this "
            "curve's average over the periods minus the base's average over the same periods "
            "(the base read with ``base_nearby`` / ``base_roll_days_before_expiry``)."
        ),
    )
    base_nearby: int | None = Field(
        default=None, ge=1, description="With ``versus_base``: the base contract month averaged."
    )
    base_roll_days_before_expiry: int | None = Field(
        default=None, ge=0, description="With ``versus_base``: the base's roll."
    )

    @model_validator(mode="after")
    def _base_side(self) -> Self:
        if not self.versus_base and (
            self.base_nearby is not None or self.base_roll_days_before_expiry is not None
        ):
            raise PydanticCustomError(
                BASE_SIDE_WITHOUT_SPREAD,
                "base_nearby / base_roll_days_before_expiry are read only with versus_base",
                {},
            )
        if self.versus_base and (
            self.base_nearby is None or self.base_roll_days_before_expiry is None
        ):
            raise PydanticCustomError(
                BASE_SIDE_WITHOUT_SPREAD,
                "a spread quote (versus_base) on a contract needs base_nearby and "
                "base_roll_days_before_expiry (the base month averaged and its roll)",
                {},
            )
        return self


BASE_SIDE_WITHOUT_SPREAD: str = "commodity_spread_quote_base_side"
"""``details[].type`` of the 422 when ``versus_base`` and the base side do not go together."""


class SpotAverageQuote(_AverageQuoteTerms):
    """An average-price quote on a spot price: the average of the spot over the periods.

    No ``nearby`` / ``roll_days_before_expiry``: a spot price has no months
    (given, they are a 422 ``commodity_spot_field_forbidden`` naming the
    field). The spot is read with its own ``interpolation``.
    """

    price: FiniteFloat = Field(description="The quoted average price.")
    nearby: int | None = Field(
        default=None, description="Not allowed on a spot quote (accepted only to name it)."
    )
    roll_days_before_expiry: int | None = Field(
        default=None, description="Not allowed on a spot quote (accepted only to name it)."
    )
    versus_base: bool = Field(
        default=False,
        description=(
            "Basis spot prices only (engine 0.17.0-commodities.4): ``price`` is a spread, this "
            "spot's average over the periods minus the base spot's average."
        ),
    )
    base_nearby: int | None = Field(
        default=None, description="Not allowed on a spot quote (accepted only to name it)."
    )
    base_roll_days_before_expiry: int | None = Field(
        default=None, description="Not allowed on a spot quote (accepted only to name it)."
    )


# ---------------------------------------------------------------------------
# Commodity curve (entity + inline body)
# ---------------------------------------------------------------------------


PRICE_XOR_QUOTE_ID: str = "commodity_price_xor_quote_id"
"""``details[].type`` of the 422 when a row has both (or, for a quote, neither)."""


def check_price_links(
    contract: CommodityContract | None, quotes: Sequence[AverageQuote] | None
) -> None:
    """Every row: ``price`` XOR ``quote_id`` (a month may have neither).

    Raises a pydantic error of type :data:`PRICE_XOR_QUOTE_ID` whose ``ctx``
    names the row (``field``, e.g. ``contract.months[3]``) and the offending
    key (``path``).
    """

    for i, month in enumerate(contract.months if contract is not None else []):
        if month.price is not None and month.quote_id is not None:
            raise PydanticCustomError(
                PRICE_XOR_QUOTE_ID,
                "{field}: give a price or a quote_id (a linked series), not both",
                {"field": f"contract.months[{i}]", "path": f"contract.months[{i}].quote_id"},
            )
    for i, quote in enumerate(quotes or []):
        if (quote.price is None) == (quote.quote_id is None):
            both = quote.price is not None
            raise PydanticCustomError(
                PRICE_XOR_QUOTE_ID,
                "{field}: give a price or a quote_id (a linked series), "
                + ("not both" if both else "one of them"),
                {
                    "field": f"average_quotes[{i}]",
                    "path": f"average_quotes[{i}].{'quote_id' if both else 'price'}",
                },
            )


BasisBasePrice = Literal["SameMonth", "MonthAverage"]


class BasisQuote(_Strict):
    """``value`` = this contract's price minus the base price for ``month``."""

    month: MonthCode
    value: FiniteFloat


class CommodityBasis(_Strict):
    """The curve is priced as a basis to another commodity curve (its base).

    Each month's price = the base price of that month + the quoted basis
    (``quotes``); months without a basis quote are filled on the basis (the
    curve's ``interpolation``) or solved by the curve's average quotes. The
    base is built first, in the same engine call. ``SameMonth``: the base
    month is this month minus ``base_month_offset`` months. ``MonthAverage``:
    the average of the base's ``base_nearby`` month over the calendar month
    (roll ``base_roll_days_before_expiry``). The engine checks which fields go
    with which mode.
    """

    base_commodity_curve_id: UuidRef | None = Field(
        default=None, description="The base: a stored commodity curve of the same currency."
    )
    base_contract_id: EngineId | None = Field(
        default=None,
        description=(
            "Inline build requests only: the contract id of a curve given in the "
            "request's ``commodity_curves``."
        ),
    )
    base_price: BasisBasePrice
    base_month_offset: int | None = Field(default=None, ge=0)
    base_nearby: int | None = Field(default=None, ge=1)
    base_roll_days_before_expiry: int | None = Field(default=None, ge=0)
    quotes: list[BasisQuote] = Field(default_factory=list)

    @model_validator(mode="after")
    def _one_base(self) -> Self:
        if (self.base_commodity_curve_id is None) == (self.base_contract_id is None):
            msg = "give exactly one of base_commodity_curve_id / base_contract_id"
            raise ValueError(msg)
        return self


class CommodityCurveBody(_Strict):
    """A futures contract, today's quotes and the build settings.

    Every month price and average quote is a typed value (``price``) or a link
    to a market-data series (``quote_id``), read at ``as_of_date`` before the
    engine call; mixed curves are allowed.
    """

    name: EntityName
    currency: CurrencyCode = Field(description="Label: the currency the prices are quoted in.")
    unit: UnitLabel | None = Field(default=None, description="Label: e.g. bbl, MMBtu, t.")
    as_of_date: date = Field(
        description="The date the quotes are for (the build's valuation date)."
    )
    contract: CommodityContract
    average_quotes: list[AverageQuote] = Field(default_factory=list)
    rule: CurveRule | None = Field(
        default=None, description="Flat or Smooth: needed when the quotes leave months open."
    )
    interpolation: CurveInterpolation | None = Field(
        default=None, description="How live months no quote touches are filled."
    )
    extrapolate_flat: bool = False
    basis: CommodityBasis | None = Field(
        default=None,
        description="Priced as a basis to another commodity curve (absent: an outright curve).",
    )

    @model_validator(mode="after")
    def _price_links(self) -> Self:
        check_price_links(self.contract, self.average_quotes)
        return self


def _no_inline_refs_in_quotes(quotes: Sequence[_AverageQuoteTerms] | None) -> None:
    for i, quote in enumerate(quotes or []):
        if quote.discounting_curve is not None:
            msg = (
                f"average_quotes[{i}].discounting_curve names an inline curve; a stored "
                "commodity curve references a stored rate curve with discount_curve_id"
            )
            raise ValueError(msg)


def _no_inline_base(basis: CommodityBasis | None) -> None:
    if basis is not None and basis.base_contract_id is not None:
        msg = (
            "basis.base_contract_id names an inline curve; a stored commodity curve "
            "references its base with basis.base_commodity_curve_id"
        )
        raise ValueError(msg)


class CommodityCurveCreate(CommodityCurveBody):
    @model_validator(mode="after")
    def _stored_refs(self) -> Self:
        _no_inline_refs_in_quotes(self.average_quotes)
        _no_inline_base(self.basis)
        return self


class CommodityCurveUpdate(_Strict):
    @model_validator(mode="before")
    @classmethod
    def _no_nulls(cls, data: Any) -> Any:  # noqa: ANN401 -- raw input
        return reject_nulls(
            data,
            ("name", "currency", "as_of_date", "contract", "average_quotes", "extrapolate_flat"),
        )

    name: EntityName | None = None
    currency: CurrencyCode | None = None
    unit: UnitLabel | None = None
    as_of_date: date | None = None
    contract: CommodityContract | None = None
    average_quotes: list[AverageQuote] | None = None
    rule: CurveRule | None = None
    interpolation: CurveInterpolation | None = None
    extrapolate_flat: bool | None = None
    basis: CommodityBasis | None = Field(
        default=None, description="``null`` makes the curve an outright curve again."
    )

    @model_validator(mode="after")
    def _stored_refs(self) -> Self:
        check_price_links(self.contract, self.average_quotes)
        _no_inline_refs_in_quotes(self.average_quotes)
        _no_inline_base(self.basis)
        return self


class CommodityCurveResponse(EntityTimestamps):
    id: UUID
    name: str
    currency: str
    unit: str | None
    as_of_date: date
    contract: CommodityContract
    average_quotes: list[AverageQuote]
    rule: CurveRule | None
    interpolation: CurveInterpolation | None
    extrapolate_flat: bool
    basis: CommodityBasis | None = None


class CommodityCurveSummary(EntityTimestamps):
    """List row with ``fields=summary`` (JSON columns left out)."""

    id: UUID
    name: str
    currency: str
    unit: str | None
    as_of_date: date
    rule: CurveRule | None
    interpolation: CurveInterpolation | None
    extrapolate_flat: bool


# ---------------------------------------------------------------------------
# Spot price (entity + inline body; engine CommoditySpotSpec)
# ---------------------------------------------------------------------------


class SpotPointOut(TypedDict):
    """Serialized ``SpotPoint`` (typed so the OpenAPI output schema is not a free-form object)."""

    date: date | str  # a date (python dumps) or its ISO string (JSON dumps)
    price: NotRequired[float]


class SpotPoint(_Strict):
    """A forward point: a price on a date, or (no ``price``) a point to be built."""

    date: IsoDate
    price: FiniteFloat | None = Field(
        default=None,
        description="The forward price; absent = to be built from the average quotes.",
    )

    @model_serializer(mode="wrap")
    def _omit_missing_price(self, handler: SerializerFunctionWrapHandler) -> SpotPointOut:
        # A point to build has no ``price`` key at all (stored and returned so).
        out: dict[str, Any] = handler(self)
        if out.get("price") is None:
            out.pop("price", None)
        return out  # type: ignore[return-value]


class SpotFixing(_Strict):
    date: IsoDate
    value: FiniteFloat


SPOT_FIELD_FORBIDDEN: str = "commodity_spot_field_forbidden"
"""``details[].type`` of the 422 when a spot average quote has ``nearby`` / roll."""


def check_spot_quotes(quotes: Sequence[SpotAverageQuote] | None) -> None:
    """A spot average quote has no ``nearby`` / ``roll_days_before_expiry``.

    Raises a pydantic error of type :data:`SPOT_FIELD_FORBIDDEN` whose ``ctx``
    names the row (``field``) and the offending key (``path``).
    """

    for i, quote in enumerate(quotes or []):
        for key in (
            "nearby",
            "roll_days_before_expiry",
            "base_nearby",
            "base_roll_days_before_expiry",
        ):
            if getattr(quote, key) is not None:
                raise PydanticCustomError(
                    SPOT_FIELD_FORBIDDEN,
                    "{path}: a spot price has no contract months; an average quote on a spot "
                    "takes no nearby, roll_days_before_expiry or base month",
                    {"field": f"average_quotes[{i}]", "path": f"average_quotes[{i}].{key}"},
                )


class SpotBasisQuote(_Strict):
    """``value`` = this spot's price minus the base spot's price on ``date``."""

    date: IsoDate
    value: FiniteFloat


class SpotBasis(_Strict):
    """The spot price is priced as a basis to another spot price (its base).

    Engine 0.17.0-commodities.4. Each point's base price is the base spot read
    on the point's date (its interpolation and ``extrapolate_flat``); a basis
    quote on a point's date gives that point base + value. Points no quote
    determines are filled on the basis with this spot's interpolation, or
    solved by its average quotes (``versus_base`` for a spread). The base is
    built first, in the same engine call.
    """

    base_commodity_spot_price_id: UuidRef | None = Field(
        default=None, description="The base: a stored spot price of the same currency."
    )
    base_spot_id: EngineId | None = Field(
        default=None,
        description=(
            "Inline requests only: the name of a spot price given in the request "
            "(``commodity_spot_prices`` of a build, ``spot_prices`` of a swap)."
        ),
    )
    quotes: list[SpotBasisQuote] = Field(default_factory=list)

    @model_validator(mode="after")
    def _one_base(self) -> Self:
        if (self.base_commodity_spot_price_id is None) == (self.base_spot_id is None):
            msg = "give exactly one of base_commodity_spot_price_id / base_spot_id"
            raise ValueError(msg)
        return self


class SpotPriceBody(_Strict):
    """A spot price assessment with forward prices by date.

    Its engine id (``spot_prices[].id``, echoed in the deltas as ``spot_id``) is
    its ``name``. A point without ``price`` is built from the average quotes
    (``POST /v1/commodity-curves/build`` with the spot; a swap builds it
    before pricing).
    """

    name: EntityName
    currency: CurrencyCode
    unit: UnitLabel | None = None
    as_of_date: date = Field(description="The date the forward prices are for.")
    pricing_calendar: Text = Field(min_length=1)
    pricing_holidays: list[IsoDate] = Field(default_factory=list)
    interpolation: SpotInterpolation
    extrapolate_flat: bool = False
    points: list[SpotPoint] = Field(min_length=1)
    fixings: list[SpotFixing] = Field(default_factory=list)
    average_quotes: list[SpotAverageQuote] = Field(
        default_factory=list,
        description="Average-price quotes the points are built from (no nearby / roll).",
    )
    rule: CurveRule | None = Field(
        default=None, description="Flat or Smooth: needed when the quotes leave points open."
    )
    basis: SpotBasis | None = Field(
        default=None,
        description="Priced as a basis to another spot price (absent: an outright spot price).",
    )

    @model_validator(mode="after")
    def _spot_quotes(self) -> Self:
        check_spot_quotes(self.average_quotes)
        return self

    def needs_build(self) -> bool:
        """True when a point has no price, there are average quotes, or it is a basis."""

        return (
            bool(self.average_quotes)
            or self.basis is not None
            or any(p.price is None for p in self.points)
        )


def _no_inline_spot_base(basis: SpotBasis | None) -> None:
    if basis is not None and basis.base_spot_id is not None:
        msg = (
            "basis.base_spot_id names an inline spot price; a stored spot price references "
            "its base with basis.base_commodity_spot_price_id"
        )
        raise ValueError(msg)


class SpotPriceCreate(SpotPriceBody):
    @model_validator(mode="after")
    def _stored_refs(self) -> Self:
        _no_inline_refs_in_quotes(self.average_quotes)
        _no_inline_spot_base(self.basis)
        return self


class SpotPriceUpdate(_Strict):
    @model_validator(mode="before")
    @classmethod
    def _no_nulls(cls, data: Any) -> Any:  # noqa: ANN401 -- raw input
        return reject_nulls(
            data,
            (
                "name",
                "currency",
                "as_of_date",
                "pricing_calendar",
                "pricing_holidays",
                "interpolation",
                "extrapolate_flat",
                "points",
                "fixings",
                "average_quotes",
            ),
        )

    name: EntityName | None = None
    currency: CurrencyCode | None = None
    unit: UnitLabel | None = None
    as_of_date: date | None = None
    pricing_calendar: Text | None = Field(default=None, min_length=1)
    pricing_holidays: list[IsoDate] | None = None
    interpolation: SpotInterpolation | None = None
    extrapolate_flat: bool | None = None
    points: list[SpotPoint] | None = Field(default=None, min_length=1)
    fixings: list[SpotFixing] | None = None
    average_quotes: list[SpotAverageQuote] | None = None
    rule: CurveRule | None = None
    basis: SpotBasis | None = Field(
        default=None, description="``null`` makes the spot price an outright spot price again."
    )

    @model_validator(mode="after")
    def _spot_quotes(self) -> Self:
        check_spot_quotes(self.average_quotes)
        _no_inline_refs_in_quotes(self.average_quotes)
        _no_inline_spot_base(self.basis)
        return self


class SpotPriceResponse(EntityTimestamps):
    id: UUID
    name: str
    currency: str
    unit: str | None
    as_of_date: date
    pricing_calendar: str
    pricing_holidays: list[str]
    interpolation: str
    extrapolate_flat: bool
    points: list[SpotPoint]
    fixings: list[SpotFixing]
    average_quotes: list[SpotAverageQuote] = Field(default_factory=list)
    rule: CurveRule | None = None
    basis: SpotBasis | None = None


class SpotPriceSummary(EntityTimestamps):
    """List row with ``fields=summary`` (JSON columns left out)."""

    id: UUID
    name: str
    currency: str
    unit: str | None
    as_of_date: date
    pricing_calendar: str
    interpolation: str
    extrapolate_flat: bool
    rule: CurveRule | None = None


# ---------------------------------------------------------------------------
# Commodity swap (engine CommoditySwap)
# ---------------------------------------------------------------------------


class CommodityQuantity(_Strict):
    value: FiniteFloat | None = Field(default=None, ge=0, description="One quantity per period.")
    values: list[Annotated[float, Field(ge=0, allow_inf_nan=False)]] | None = Field(
        default=None, description="One quantity per period, in period order."
    )
    basis: QuantityBasis

    @model_validator(mode="after")
    def _one_of(self) -> Self:
        if (self.value is None) == (self.values is None):
            msg = "give exactly one of value / values"
            raise ValueError(msg)
        return self


class FixedPrice(_Strict):
    price: FiniteFloat | None = None
    prices: list[Annotated[float, Field(allow_inf_nan=False)]] | None = None

    @model_validator(mode="after")
    def _one_of(self) -> Self:
        if (self.price is None) == (self.prices is None):
            msg = "give exactly one of price / prices"
            raise ValueError(msg)
        return self


FuturesObservation = Literal["DailyAverage", "OnePricePerPeriod"]


class FuturesPrice(_Strict):
    """The average of the ``nearby`` month of a futures contract, plus ``spread``.

    ``observation`` (engine 0.17.0-commodities.4): ``DailyAverage`` (default)
    averages the ``nearby`` month over the period's pricing days (``nearby``
    and ``roll_days_before_expiry`` required); ``OnePricePerPeriod`` reads ONE
    price per period, for a contract whose settlement is itself a period
    average: the month of the period's last day, on the earlier of the payment
    date and that month's last trading date. ``nearby`` / roll and quantities
    per pricing day are then refused by the engine.
    """

    commodity_curve_id: UuidRef | None = Field(
        default=None, description="A stored commodity curve (built before pricing)."
    )
    contract_id: EngineId | None = Field(
        default=None,
        description="Inline requests only: the contract id of a curve in ``commodity_curves``.",
    )
    nearby: int | None = Field(
        default=None, ge=1, description="DailyAverage: 1 = front month (required)."
    )
    roll_days_before_expiry: int | None = Field(
        default=None,
        ge=0,
        description="DailyAverage: roll this many pricing days early (required).",
    )
    spread: FiniteFloat = 0.0
    observation: FuturesObservation | None = Field(
        default=None,
        description="DailyAverage (absent = DailyAverage) or OnePricePerPeriod.",
    )

    @model_validator(mode="after")
    def _one_ref(self) -> Self:
        if (self.commodity_curve_id is None) == (self.contract_id is None):
            msg = "give exactly one of commodity_curve_id / contract_id"
            raise ValueError(msg)
        if self.observation != "OnePricePerPeriod" and (
            self.nearby is None or self.roll_days_before_expiry is None
        ):
            msg = (
                "nearby and roll_days_before_expiry are required with observation DailyAverage "
                "(the default)"
            )
            raise ValueError(msg)
        return self


class SpotPrice(_Strict):
    """The average of a spot price over the period's pricing days, plus ``spread``."""

    spot_price_id: UuidRef | None = Field(default=None, description="A stored spot price.")
    spot_id: EngineId | None = Field(
        default=None,
        description="Inline requests only: the name of a spot price in ``spot_prices``.",
    )
    spread: FiniteFloat = 0.0

    @model_validator(mode="after")
    def _one_ref(self) -> Self:
        if (self.spot_price_id is None) == (self.spot_id is None):
            msg = "give exactly one of spot_price_id / spot_id"
            raise ValueError(msg)
        return self


_PRICE_MODELS: dict[str, type[BaseModel]] = {
    "CommodityFixedPrice": FixedPrice,
    "FuturesFloatingPrice": FuturesPrice,
    "SpotFloatingPrice": SpotPrice,
}


class CommoditySwapLeg(_Strict):
    """One leg: a fixed price, or the average of a futures contract or a spot price."""

    pay_receive: PayReceive
    periods: CommodityPeriods
    quantity: CommodityQuantity
    price_type: PriceType
    price: FixedPrice | FuturesPrice | SpotPrice
    payment_calendar: Text = Field(min_length=1)
    payment_lag: int = Field(ge=0)
    payment_convention: Text = Field(min_length=1)
    discount_curve_id: UuidRef | None = Field(
        default=None, description="A stored rate curve discounting the leg's payments."
    )
    discounting_curve: EngineId | None = Field(
        default=None,
        description="Inline requests only: the id of a curve given in the request's ``curves``.",
    )

    @model_validator(mode="before")
    @classmethod
    def _price_by_type(cls, data: Any) -> Any:  # noqa: ANN401 -- raw input
        if isinstance(data, dict):
            model = _PRICE_MODELS.get(str(data.get("price_type")))
            raw = data.get("price")
            if model is not None and isinstance(raw, dict):
                data = {**data, "price": model.model_validate(raw)}
        return data

    @model_validator(mode="after")
    def _consistent(self) -> Self:
        model = _PRICE_MODELS[self.price_type]
        if not isinstance(self.price, model):
            msg = f"price does not match price_type {self.price_type}"
            raise ValueError(msg)
        if (self.discount_curve_id is None) == (self.discounting_curve is None):
            msg = "give exactly one of discount_curve_id / discounting_curve"
            raise ValueError(msg)
        return self


_COMMON_PRICING_DESCRIPTION = (
    "Engine 0.17.0-commodities.4: with two floating legs, a period's pricing days are the days "
    "both legs price (default false: each leg its own days). A fixed leg or a leg reading one "
    "price per period is refused by the engine."
)


class CommoditySwapTrade(_Strict):
    leg1: CommoditySwapLeg
    leg2: CommoditySwapLeg
    common_pricing: bool = Field(default=False, description=_COMMON_PRICING_DESCRIPTION)


def _stored_leg_refs(leg: CommoditySwapLeg | None, label: str) -> None:
    if leg is None:
        return
    if leg.discounting_curve is not None:
        msg = f"{label}.discounting_curve: a stored swap uses a stored curve (discount_curve_id)"
        raise ValueError(msg)
    if isinstance(leg.price, FuturesPrice) and leg.price.contract_id is not None:
        msg = f"{label}.price.contract_id: a stored swap uses a stored curve (commodity_curve_id)"
        raise ValueError(msg)
    if isinstance(leg.price, SpotPrice) and leg.price.spot_id is not None:
        msg = f"{label}.price.spot_id: a stored swap references a stored spot price (spot_price_id)"
        raise ValueError(msg)


class CommoditySwapCreate(_Strict):
    name: EntityName
    leg1: CommoditySwapLeg
    leg2: CommoditySwapLeg
    common_pricing: bool = Field(default=False, description=_COMMON_PRICING_DESCRIPTION)
    trade_info: TradeInfo = Field(default_factory=TradeInfo)

    @model_validator(mode="after")
    def _stored_refs(self) -> Self:
        _stored_leg_refs(self.leg1, "leg1")
        _stored_leg_refs(self.leg2, "leg2")
        return self


class CommoditySwapUpdate(_Strict):
    @model_validator(mode="before")
    @classmethod
    def _no_nulls(cls, data: Any) -> Any:  # noqa: ANN401 -- raw input
        return reject_nulls(data, ("name", "leg1", "leg2", "common_pricing", "trade_info"))

    name: EntityName | None = None
    leg1: CommoditySwapLeg | None = None
    leg2: CommoditySwapLeg | None = None
    common_pricing: bool | None = None
    trade_info: TradeInfo | None = None

    @model_validator(mode="after")
    def _stored_refs(self) -> Self:
        _stored_leg_refs(self.leg1, "leg1")
        _stored_leg_refs(self.leg2, "leg2")
        return self


class CommoditySwapResponse(EntityTimestamps, TradeSummaryFields):
    id: UUID
    name: str
    leg1: CommoditySwapLeg
    leg2: CommoditySwapLeg
    common_pricing: bool = False
    trade_info: dict[str, Any] = Field(default_factory=dict)


class CommoditySwapSummary(EntityTimestamps, TradeSummaryFields):
    """List row with ``fields=summary``: the legs (JSON columns) left out."""

    id: UUID
    name: str
    common_pricing: bool = False
    trade_info: dict[str, Any] = Field(default_factory=dict)


# ---------------------------------------------------------------------------
# POST /v1/commodity-curves/build
# ---------------------------------------------------------------------------


class CalendarOverride(_Strict):
    """Holidays added to / removed from a named calendar for this request only."""

    calendar: Text = Field(min_length=1)
    added_holidays: list[IsoDate] = Field(default_factory=list)
    removed_holidays: list[IsoDate] = Field(default_factory=list)


class CommodityCurveBuildRequest(_Strict):
    """Build one commodity curve or one spot price, stored or inline. Nothing is stored.

    A curve (``commodity_curve_id`` and / or ``commodity_curve``) or a spot
    price (``commodity_spot_price_id`` and / or ``commodity_spot_price``). With
    both the id and the body, the body is built (an edited, unsaved stored
    entity) and the id identifies it: a base chain that leads back to that id
    reaches the edited body (a cycle is ``BasisCycle``), and the response
    echoes the id. A basis curve's base
    (and its base, ...) is built in the same engine call: a stored base by
    ``basis.base_commodity_curve_id``, an inline base given in
    ``commodity_curves`` and named by ``basis.base_contract_id``.
    """

    commodity_curve_id: UUID | None = None
    commodity_curve: CommodityCurveBody | None = None
    commodity_spot_price_id: UUID | None = None
    commodity_spot_price: SpotPriceBody | None = None
    commodity_curves: list[CommodityCurveBody] = Field(
        default_factory=list,
        description=(
            "Inline base curves an inline basis curve names with ``basis.base_contract_id`` "
            "(not built on their own: only as bases)."
        ),
    )
    commodity_spot_prices: list[SpotPriceBody] = Field(
        default_factory=list,
        description=(
            "Inline base spot prices an inline basis spot price names with "
            "``basis.base_spot_id`` (= their name; built only as bases)."
        ),
    )
    curves: list[dict[str, Any]] = Field(
        default_factory=list,
        description=(
            "Inline rate curves an inline curve's average quotes name with "
            "``discounting_curve`` (engine or entity curve shape)."
        ),
    )
    calendar_overrides: list[CalendarOverride] = Field(
        default_factory=list,
        description="Request-only holiday changes (they move the pricing days an average reads).",
    )
    include_details: bool = Field(
        default=False,
        description="Add each average quote's weights and each month's sensitivities.",
    )

    @model_validator(mode="after")
    def _one_of(self) -> Self:
        curve = self.commodity_curve_id is not None or self.commodity_curve is not None
        spot = self.commodity_spot_price_id is not None or self.commodity_spot_price is not None
        if curve == spot:
            msg = (
                "give a commodity curve (commodity_curve_id and / or commodity_curve) or a "
                "spot price (commodity_spot_price_id and / or commodity_spot_price), not both"
            )
            raise ValueError(msg)
        return self


class _Report(BaseModel):
    # Engine report fields pass through: a field the engine adds later is kept.
    model_config = ConfigDict(extra="allow")


class QuoteSensitivity(_Report):
    month: str | None = Field(default=None, description="A direct price's (or basis') month.")
    date: str | None = Field(default=None, description="Spot builds: a direct point's date.")
    average_quote: int | None = Field(default=None, description="An average quote's index.")
    value: float = Field(description="d price / d quote.")
    curve: int | None = Field(
        default=None,
        description=(
            "Basis builds: the input belongs to a base (the engine's entry index); absent for "
            "the entry's own inputs. ``curve_name`` / ``commodity_curve_id`` / "
            "``commodity_spot_price_id`` name it."
        ),
    )
    curve_name: str | None = Field(default=None, description="The base the input belongs to.")
    commodity_curve_id: str | None = Field(default=None, description="Stored base curve id.")
    commodity_spot_price_id: str | None = Field(
        default=None, description="Stored base spot price id."
    )
    commodity_curve_role: Literal["base"] | None = Field(
        default=None, description="``base`` on a base's input (absent on the entry's own)."
    )


ReportSource = Literal["Quoted", "Solved", "Assumed", "Interpolated", "Extrapolated", "Basis"] | str


class ReportMonth(_Report):
    month: str
    price: float
    source: ReportSource
    sensitivities: list[QuoteSensitivity] | None = None
    base_price: float | None = Field(
        default=None, description="Basis curves: the base price of the month."
    )
    basis: float | None = Field(
        default=None, description="Basis curves: price - base_price (quoted or filled)."
    )


class ReportPoint(_Report):
    """Spot builds: one forward point of the built spot."""

    date: str
    price: float
    source: ReportSource
    sensitivities: list[QuoteSensitivity] | None = None
    base_price: float | None = Field(
        default=None, description="Basis spot prices: the base spot read on the point's date."
    )
    basis: float | None = Field(default=None, description="Basis spot prices: price - base_price.")


class QuoteWeight(_Report):
    month: str | None = None
    date: str | None = Field(default=None, description="Spot builds: the point weighted.")
    weight: float


class ReportAverageQuote(_Report):
    repriced: float
    difference: float
    status: Literal["Used", "Redundant"] | str
    weights: list[QuoteWeight] | None = None
    constant: float | None = None


class CommodityCurveReport(_Report):
    """The engine's build report (``BuildCommodityCurvesResponse.curves[].report``)."""

    status: Literal["Unique", "Underdetermined"] | str
    rule: str | None = None
    unknowns: int
    equations: int
    rank: int
    max_repricing_difference: float
    months: list[ReportMonth] = Field(default_factory=list)
    points: list[ReportPoint] = Field(
        default_factory=list, description="Spot builds (instead of months): every point."
    )
    average_quotes: list[ReportAverageQuote] = Field(default_factory=list)
    max_sensitivity: float | None = Field(
        default=None, description="With include_details: large = fragile build."
    )


class ResolvedPriceQuote(_Strict):
    """A linked row's value as read from market data for this build / price."""

    field: str = Field(
        description="The row in the curve body: ``contract.months[3]`` / ``average_quotes[0]``."
    )
    path: str = Field(description="The link itself: ``<field>.quote_id``.")
    quote_id: str = Field(description="The market-data series read.")
    value: float = Field(description="The value read (a price level, never scaled).")
    date: _Date = Field(description="The date of the value read (on or before the as-of).")
    source: str | None = Field(
        default=None, description="Provenance of the value (``manual``, ``csv``, a feed)."
    )
    source_label: str | None = Field(
        default=None,
        description=(
            "Where the value comes from, for people: the label given at import (e.g. "
            "``synthetic``), else the feed's source tag, else null."
        ),
    )
    month: str | None = Field(default=None, description="A month row's delivery month.")
    average_quote: int | None = Field(default=None, description="An average quote's index.")


class BuiltSpotPoint(_Strict):
    date: str
    price: float


class BuiltSpot(_Strict):
    """A built spot price (engine ``CommoditySpotSpec``): every point priced.

    ``id`` is the spot price's name; ``points`` can replace the entity's points
    as is ("use built points").
    """

    id: str
    pricing_calendar: str
    pricing_holidays: list[str] = Field(default_factory=list)
    interpolation: str
    extrapolate_flat: bool = False
    points: list[BuiltSpotPoint]
    fixings: list[SpotFixing] = Field(default_factory=list)


class BuiltBase(_Strict):
    """A base built for a basis curve or basis spot price (in the same engine call).

    A contract base has ``commodity_curve_id`` / ``contract_id`` / ``contract``;
    a spot base (engine 0.17.0-commodities.4) ``commodity_spot_price_id`` /
    ``spot``.
    """

    commodity_curve_id: UUID | None = None
    commodity_spot_price_id: UUID | None = None
    name: str
    contract_id: str | None = None
    currency: str
    unit: str | None
    contract: CommodityContract | None = None
    spot: BuiltSpot | None = None
    report: CommodityCurveReport
    resolved_quotes: list[ResolvedPriceQuote] = Field(default_factory=list)


class CommodityCurveBuildResponse(_Strict):
    """A built commodity curve (``contract``) or a built spot price (``spot``)."""

    request_id: str | None
    commodity_curve_id: UUID | None = None
    commodity_spot_price_id: UUID | None = None
    name: str
    currency: str
    unit: str | None
    as_of_date: date
    contract: CommodityContract | None = Field(
        default=None, description="Curve builds: the contract with every live month priced."
    )
    spot: BuiltSpot | None = Field(
        default=None, description="Spot builds: the spot price with every point priced."
    )
    report: CommodityCurveReport
    bases: list[BuiltBase] = Field(
        default_factory=list,
        description="Basis curves: the base curve(s) built first, nearest base first.",
    )
    resolved_quotes: list[ResolvedPriceQuote] = Field(
        default_factory=list,
        description="Per linked row: the value read from market data, its date and source.",
    )


# ---------------------------------------------------------------------------
# POST /v1/price/swap/commodity
# ---------------------------------------------------------------------------


class CommoditySwapPriceRequest(_Strict):
    """Price a commodity swap, stored (``commodity_swap_id``) or inline (``commodity_swap``).

    Every commodity curve a futures leg uses is built first from its stored (or
    inline) quotes; the swap is priced on the built contracts.
    """

    market_snapshot_id: UUID | None = market_snapshot_request_field()

    commodity_swap_id: UUID | None = None
    commodity_swap: CommoditySwapTrade | None = None
    as_of: date
    commodity_curves: list[CommodityCurveBody] = Field(
        default_factory=list, description="Inline curves (legs name them by contract_id)."
    )
    spot_prices: list[SpotPriceBody] = Field(
        default_factory=list, description="Inline spot prices (legs name them by spot_id = name)."
    )
    curves: list[dict[str, Any]] = Field(
        default_factory=list,
        description="Inline rate curves (legs name them by discounting_curve = curve id).",
    )
    calendar_overrides: list[CalendarOverride] = Field(
        default_factory=list,
        description="Request-only holiday changes (pricing, payment and build calendars).",
    )
    include_flows: bool = False
    include_observations: bool = False
    include_build_details: bool = Field(
        default=False,
        description=(
            "Kept for compatibility, no effect since engine 0.17.0-commodities.4: the curves "
            "are built inside the pricing call and every build summary carries "
            "``max_sensitivity``."
        ),
    )

    @model_validator(mode="after")
    def _one_of(self) -> Self:
        if (self.commodity_swap_id is None) == (self.commodity_swap is None):
            msg = "give exactly one of commodity_swap_id / commodity_swap"
            raise ValueError(msg)
        return self


class CommodityObservation(_Report):
    date: str
    contract_month: str | None = None
    price: float
    source: Literal["Fixing", "Curve"] | str


class CommodityFlow(_Report):
    start_date: str
    end_date: str
    payment_date: str
    pricing_days: int
    realised_days: int
    average: float | None = None
    realised_average: float | None = None
    expected_average: float | None = None
    spread: float | None = None
    price: float | None = None
    quantity: float
    amount: float
    discount: float
    present_value: float
    observations: list[CommodityObservation] | None = None


class CommodityLegResult(_Report):
    npv: float
    flows: list[CommodityFlow] | None = None


class CommodityPriceDelta(_Report):
    contract_id: str | None = None
    month: str | None = None
    spot_id: str | None = None
    date: str | None = None
    delta: float


class CommodityQuoteDelta(_Report):
    """The NPV change per unit change of one INPUT of a built curve / spot price.

    Engine fields: ``curve_id`` (the engine entry: a contract id or a spot
    price's name), ``month`` or ``date`` (a direct price or a basis quote) or
    ``average_quote`` (an index), ``delta``. Platform fields name the entity
    and the row of its body: ``kind``, ``name``, ``commodity_curve_id`` /
    ``commodity_spot_price_id`` (stored), ``field`` (``contract.months[i]``,
    ``points[i]``, ``basis.quotes[i]``, ``average_quotes[k]``) and, for a
    linked row, ``quote_id``.
    """

    curve_id: str
    month: str | None = None
    date: str | None = None
    average_quote: int | None = None
    delta: float
    kind: Literal["commodity_curve", "spot_price"] | None = None
    name: str | None = None
    commodity_curve_id: str | None = None
    commodity_spot_price_id: str | None = None
    field: str | None = None
    quote_id: str | None = None


class CommoditySwapResult(_Report):
    """The engine's answer for the swap (``PriceCommoditySwapResponse.swaps[0]``)."""

    npv: float
    fair_fixed_price: float | None = None
    fair_spread: float | None = None
    legs: list[CommodityLegResult]
    deltas: list[CommodityPriceDelta] = Field(default_factory=list)
    quote_deltas: list[CommodityQuoteDelta] = Field(
        default_factory=list,
        description=(
            "Engine 0.17.0-commodities.4: the NPV change per unit change of each input quote "
            "of each curve / spot price built for the swap (``deltas`` are per built price)."
        ),
    )


class BuildReportSummary(_Report):
    """A build summary (engine ``curve_builds[]`` of the pricing response + the rule sent)."""

    status: str
    rule: str | None = None
    unknowns: int | None = None
    equations: int | None = None
    rank: int | None = None
    max_repricing_difference: float
    max_sensitivity: float | None = None
    months: list[ReportMonth] = Field(default_factory=list)
    points: list[ReportPoint] = Field(default_factory=list)


class CurveBuildUsed(_Strict):
    """One entry the engine built inside the pricing call (``curve_builds[]``, request order)."""

    id: str = Field(description="The engine entry id: a contract id or a spot price's name.")
    kind: Literal["commodity_curve", "spot_price"]
    name: str
    commodity_curve_id: UUID | None = None
    commodity_spot_price_id: UUID | None = None
    role: Literal["leg", "base"] = "leg"
    status: str
    max_repricing_difference: float
    max_sensitivity: float | None = None


class CommodityCurveUsed(_Strict):
    commodity_curve_id: UUID | None = None
    name: str
    contract_id: str
    currency: str
    unit: str | None
    role: Literal["leg", "base"] = Field(
        default="leg",
        description="``leg``: a leg reads it; ``base``: built only as a basis curve's base.",
    )
    base_contract_id: str | None = Field(
        default=None, description="Basis curves: the contract id of the base."
    )
    report: BuildReportSummary
    resolved_quotes: list[ResolvedPriceQuote] = Field(
        default_factory=list,
        description="Per linked row of this curve: the value read, its date and source.",
    )


class SpotPriceUsed(_Strict):
    spot_price_id: UUID | None = None
    name: str
    currency: str
    unit: str | None
    role: Literal["leg", "base"] = Field(
        default="leg",
        description="``leg``: a leg reads it; ``base``: built only as a basis spot price's base.",
    )
    base_spot_price_name: str | None = Field(
        default=None, description="Basis spot prices: the name (engine id) of the base."
    )
    report: BuildReportSummary | None = Field(
        default=None, description="A spot price built in the pricing call (summary)."
    )


class DiscountCurveUsed(_Strict):
    curve_id: UUID | None = None
    name: str
    engine_id: str
    currency: str | None


class CommoditySwapPriceResponse(_Strict):
    market_snapshot_id: UUID | None = market_snapshot_response_field()
    pricing_history_id: str | None
    request_id: str | None
    as_of: date
    result: CommoditySwapResult
    commodity_curves: list[CommodityCurveUsed]
    spot_prices: list[SpotPriceUsed]
    discount_curves: list[DiscountCurveUsed]
    curve_builds: list[CurveBuildUsed] = Field(
        default_factory=list,
        description="Every entry built in the pricing call, in the engine's request order.",
    )


__all__ = [
    "PRICE_XOR_QUOTE_ID",
    "SPOT_FIELD_FORBIDDEN",
    "AverageQuote",
    "BasisQuote",
    "BuildReportSummary",
    "BuiltBase",
    "BuiltSpot",
    "BuiltSpotPoint",
    "CalendarOverride",
    "CommodityBasis",
    "CommodityContract",
    "CommodityCurveBody",
    "CommodityCurveBuildRequest",
    "CommodityCurveBuildResponse",
    "CommodityCurveCreate",
    "CommodityCurveReport",
    "CommodityCurveResponse",
    "CommodityCurveSummary",
    "CommodityCurveUpdate",
    "CommodityCurveUsed",
    "CommodityPeriods",
    "CommodityQuoteDelta",
    "CommoditySwapCreate",
    "CommoditySwapLeg",
    "CommoditySwapPriceRequest",
    "CommoditySwapPriceResponse",
    "CommoditySwapResponse",
    "CommoditySwapResult",
    "CommoditySwapSummary",
    "CommoditySwapTrade",
    "CommoditySwapUpdate",
    "CurveBuildUsed",
    "DiscountCurveUsed",
    "FixedPrice",
    "FuturesPrice",
    "ReportPoint",
    "ResolvedPriceQuote",
    "SpotAverageQuote",
    "SpotBasis",
    "SpotBasisQuote",
    "SpotPrice",
    "SpotPriceBody",
    "SpotPriceCreate",
    "SpotPriceResponse",
    "SpotPriceSummary",
    "SpotPriceUpdate",
    "SpotPriceUsed",
    "check_price_links",
    "check_spot_quotes",
]
