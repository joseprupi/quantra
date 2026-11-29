"""Engine wire-layer for the CDS pricing path.

Three callables, structurally identical to the swap_ir / swaption /
bonds ``engine_io`` modules (the per-product split):

* :func:`build_cds_request` — turn one :class:`EngineBatch[CdsTrade]`
  into the FlatBuffers payload the engine expects on the
  :attr:`EngineRpc.PRICE_CDS` RPC.
* :func:`decode_cds_response` — turn the engine's
  ``PriceCDSResponse`` flatbuffer into a typed
  :class:`CdsResult` sequence (one per trade in the batch, in
  input order).
* :func:`price_cds_batch` — the per-product translator the
  concurrency seam's :func:`execute` runner injects via its
  ``price_batch=`` parameter.

The orchestrator's API surface (``CdsTrade.cds`` body — loose
JSONB) stays intentionally schema-light; this module
fills in the per-trade CDS schedule + side / coupon / convention
detail. The market-data context (discount curve + credit curve +
CDS model) is built **faithfully** from the route-captured
:class:`ResolvedMarketData`: the discount curve
+ quotes are translated by
:func:`quantra_orchestrator.pricing._translator.build_pricing_from_resolved`
and the credit curve by
:func:`quantra_orchestrator.pricing._translator.translate_credit_curve`
(flat-hazard or inline par-spread bootstrap — never the canonical
2 % / 40 % fixture). The per-trade discount / credit-curve refs honour
the resolved entity ids; the cds model ref points at the
default MidPoint model id (pure config).

Trade-body keys honored (top-level on ``trade.cds`` *or* nested
under ``trade.cds["cds"]``; the latter matches the engine's own
``cds_request.json`` example shape):

* ``side`` (``"Buyer"`` / ``"Seller"``, default ``"Buyer"``).
* ``notional`` (float, default 10_000_000.0).
* ``running_coupon`` (float, default 0.01 = 100bps).
* ``upfront`` (float, default 0.0).
* ``day_counter`` (string enum name, default ``"Actual360"``).
* ``business_day_convention`` (string enum name, default
  ``"Following"``).
* ``protection_start`` / ``upfront_date`` / ``trade_date``
  (YYYY-MM-DD; default to the ``as_of`` carried in
  ``shared_inputs`` so the schedule lands on the same date).
* ``cash_settlement_days`` (int, default 3).
* ``settles_accrual`` / ``pays_at_default_time`` /
  ``rebates_accrual`` (bool, defaults match the engine's CDS
  defaults).
* ``last_period_day_counter`` (string enum, default
  ``"Actual360"``).

Schedule keys honored under ``trade.cds["schedule"]`` (matches the
engine's ``cds_request.json``):

* ``effective_date`` / ``termination_date`` (YYYY-MM-DD, **required**).
* ``calendar`` (default ``TARGET``), ``frequency`` (``Quarterly``),
  ``convention`` (``Following``), ``termination_date_convention``
  (``Unadjusted``), ``date_generation_rule`` (``TwentiethIMM``),
  ``end_of_month`` (``false``) — engine enum names.

Every enum / boolean key above is read strictly: an unknown name or a wrong
JSON type is the 422 ``invalid_trade_field`` (it used to fall back to the
default silently).

The RPC name is :attr:`EngineRpc.PRICE_CDS` — the canonical entry
in the engine's ``rpc_service QuantraServer`` block. Already
present in :mod:`quantra_common.engine_client.rpcs`;
no D# mismatch needs to be proposed.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import Any, Final

from quantra_common.engine_client import EngineClient, EngineRpc
from quantra_common.engine_client._generated.quantra.CDS import CDST
from quantra_common.engine_client._generated.quantra.enums.BusinessDayConvention import (
    BusinessDayConvention,
)
from quantra_common.engine_client._generated.quantra.enums.Calendar import Calendar
from quantra_common.engine_client._generated.quantra.enums.DateGenerationRule import (
    DateGenerationRule,
)
from quantra_common.engine_client._generated.quantra.enums.DayCounter import DayCounter
from quantra_common.engine_client._generated.quantra.enums.Frequency import Frequency
from quantra_common.engine_client._generated.quantra.enums.ProtectionSide import (
    ProtectionSide,
)
from quantra_common.engine_client._generated.quantra.PriceCDS import PriceCDST
from quantra_common.engine_client._generated.quantra.PriceCDSRequest import (
    PriceCDSRequestT,
)
from quantra_common.engine_client._generated.quantra.PriceCDSResponse import (
    PriceCDSResponse,
)
from quantra_common.engine_client._generated.quantra.Pricing import PricingT
from quantra_common.engine_client._generated.quantra.Schedule import ScheduleT
from quantra_orchestrator.pricing._trade_fields import (
    ScheduleDefaults,
    check_dates_ordered,
    read_bool,
    read_date,
    read_enum,
    read_int,
    read_number,
    read_rate,
    read_schedule,
    reject_unknown_keys,
    require_enum,
)
from quantra_orchestrator.pricing._translator import (
    DEFAULT_CDS_MODEL_ID,
    CreditCurveTranslationError,
    CurveRole,
    QuoteResolutionError,
    ResolvedMarketData,
    TranslationError,
    build_pricing_from_resolved,
    resolved_credit_curve_id,
    resolved_curve_id,
)
from quantra_orchestrator.pricing.cds.errors import (
    CdsCreditCurveResolutionFailedError,
    CdsCurveResolutionFailedError,
    CdsMissingTradeFieldsError,
    CdsQuoteResolutionFailedError,
)
from quantra_orchestrator.pricing.cds.models import CdsResult, CdsTrade
from quantra_orchestrator.pricing.concurrency import DEFAULT_MAX_CONCURRENCY, EngineBatch
from quantra_orchestrator.pricing.errors import map_generic_translation_error
from quantra_orchestrator.pricing.market_bundle import BundleItem, pack_request, price_bundle
from quantra_orchestrator.tracing.stages import serialize_fb_object

CDS_ENGINE_RPC: Final[EngineRpc] = EngineRpc.PRICE_CDS

_PRODUCT: Final[str] = "cds"
# Economic fields with NO sensible market-convention default. Historically a
# missing key here silently priced a fixture CDS (10M notional, 1 %
# running coupon, a 2025→2030 schedule). Now a hard 422
# ``cds_missing_trade_fields`` per field; the schedule dates are reported
# with a ``schedule.`` prefix.
_REQUIRED_CDS_FIELDS: Final[tuple[str, ...]] = (
    "notional",
    "running_coupon",
)
_REQUIRED_CDS_SCHEDULE_FIELDS: Final[tuple[str, ...]] = (
    "effective_date",
    "termination_date",
)
_DEFAULT_UPFRONT: Final[float] = 0.0
_DEFAULT_CASH_SETTLEMENT_DAYS: Final[int] = 3

_CDS_SCHEDULE_KEYS: Final[tuple[str, ...]] = (
    "calendar",
    "frequency",
    "convention",
    "termination_date_convention",
    "date_generation_rule",
    "end_of_month",
    "effective_date",
    "termination_date",
)
_CDS_KEYS: Final[tuple[str, ...]] = (
    "side",
    "notional",
    "running_coupon",
    "upfront",
    "upfront_date",
    "day_counter",
    "business_day_convention",
    "last_period_day_counter",
    "settles_accrual",
    "pays_at_default_time",
    "rebates_accrual",
    "cash_settlement_days",
    "protection_start",
    "trade_date",
    "schedule",
    # Not trade inputs: the saved trade's market references and storage markers.
    "cds",
    "pricing",
    "seed_example",
    "local_id",
    "name",
    "description",
)

# The CDS schedule conventions this path always used (ISDA standard); every key
# is overridable from ``trade.cds["schedule"]``.
_CDS_SCHEDULE_DEFAULTS: Final[ScheduleDefaults] = ScheduleDefaults(
    calendar=Calendar.TARGET,
    frequency=Frequency.Quarterly,
    convention=BusinessDayConvention.Following,
    termination_date_convention=BusinessDayConvention.Unadjusted,
    date_generation_rule=DateGenerationRule.TwentiethIMM,
)


def _pricing_from_resolved(resolved: ResolvedMarketData) -> PricingT:
    """Build the ``Pricing`` graph faithfully, mapping translator errors to cds 422s.

    The neutral translator failures are mapped onto the cds
    error codes so the catalog is unchanged: a quote miss →
    ``cds_quote_resolution_failed``; a credit-curve translation failure →
    ``cds_credit_curve_resolution_failed`` (the distinct credit bundle
    stage); a rates-curve translation failure →
    ``cds_curve_resolution_failed``.
    """

    try:
        return build_pricing_from_resolved(resolved)
    except QuoteResolutionError as exc:
        raise CdsQuoteResolutionFailedError(
            missing_canonical_ids=exc.missing_canonical_ids,
            as_of=resolved.as_of,
        ) from exc
    except TranslationError as exc:
        generic = map_generic_translation_error(exc, product=_PRODUCT)
        if generic is not None:
            raise generic from exc
        reason = str(getattr(exc, "reason", exc))
        details = getattr(exc, "details", None)
        if isinstance(exc, CreditCurveTranslationError):
            raise CdsCreditCurveResolutionFailedError(reason=reason, details=details) from exc
        raise CdsCurveResolutionFailedError(reason=reason, details=details) from exc


def build_cds_request(
    trades: Sequence[CdsTrade],
    shared_inputs: Mapping[str, Any],
    *,
    resolved: ResolvedMarketData,
) -> bytes:
    """Encode one batch of CDS trades as ``PriceCDSRequest`` bytes.

    See :func:`build_cds_request_object` for what the request carries.
    """

    return pack_request(build_cds_request_object(trades, shared_inputs, resolved=resolved))


def build_cds_request_object(
    trades: Sequence[CdsTrade],
    shared_inputs: Mapping[str, Any],
    *,
    resolved: ResolvedMarketData,
) -> PriceCDSRequestT:
    """Encode one batch of CDS trades as ``PriceCDSRequest``.

    The ``Pricing`` context is built faithfully from the caller's resolved
    discount curve + quotes + credit curve, not a
    canonical fixture; the resolved graph reaches here by route-closure capture
    , not the ``shared_inputs`` channel. Every trade in the batch
    references the resolved discount-curve id (by role), the resolved
    credit-curve id, and the default MidPoint cds model id; the engine looks
    them up in :class:`Pricing.rates.curves`,
    :class:`Pricing.credit.credit_curves` and
    :class:`Pricing.volatility.models` respectively.
    """

    if resolved.credit_curve is None:
        # The cds route always resolves a credit curve; guard so a programming
        # error surfaces as the typed 422 rather than an engine-side all-zero
        # price (root cause).
        raise CdsCreditCurveResolutionFailedError(
            reason="No resolved credit curve to translate into the cds request.",
            details=[{"role": "credit"}],
        )

    discount_curve_id = resolved.curve_id_for_role(CurveRole.DISCOUNT) or (
        resolved_curve_id(resolved.curves[0]) if resolved.curves else ""
    )
    credit_curve_id = resolved_credit_curve_id(resolved.credit_curve)

    request = PriceCDSRequestT()
    request.pricing = _pricing_from_resolved(resolved)
    request.cdsList = [
        _build_one_cds(
            trade,
            shared_inputs,
            discount_curve_id=discount_curve_id,
            credit_curve_id=credit_curve_id,
        )
        for trade in trades
    ]
    return request


def decode_cds_response(
    response_bytes: bytes,
    *,
    expected_count: int,
) -> list[CdsResult]:
    """Decode ``PriceCDSResponse`` bytes into typed :class:`CdsResult` instances.

    Each :class:`CDSValues` flatbuffer carries the per-trade
    diagnostics ``cds_response.fbs`` documents: ``npv``,
    ``fair_spread`` (par spread in decimal), ``fair_upfront``,
    ``default_leg_npv`` (also surfaced as ``protection_leg_npv`` in
    the orchestrator's typed result), and ``premium_leg_npv``. The
    engine populates every field on a non-error response; we
    propagate them verbatim plus a thin ``extras`` carry for any
    future enrichment.
    """

    if not response_bytes:
        msg = "decode_cds_response: empty engine response."
        raise ValueError(msg)
    try:
        response = PriceCDSResponse.GetRootAs(response_bytes, 0)
        actual = response.CdsListLength()
    except Exception as exc:
        msg = f"decode_cds_response: malformed engine response ({exc})."
        raise ValueError(msg) from exc

    if actual != expected_count:
        msg = f"decode_cds_response: engine returned {actual} result(s), expected {expected_count}."
        raise ValueError(msg)

    results: list[CdsResult] = []
    for i in range(actual):
        cds_response = response.CdsList(i)
        if cds_response is None:
            msg = f"decode_cds_response: null CDS result at index {i}."
            raise ValueError(msg)
        # ``CDSValues.error`` is retired (deprecated in engine 0.17.5, never
        # written since 0.17.0): a per-trade failure refuses the whole request
        # (gRPC status), which the route maps; the binding has no accessor.
        default_leg_npv = float(cds_response.DefaultLegNpv())
        # ``CDSValues.fair_spread`` is presence-optional (absent when QuantLib
        # cannot express a fair spread, e.g. a zero-running-coupon CDS) — the
        # accessor returns ``None`` for an absent field; keep it None-safe.
        fair_spread_raw = cds_response.FairSpread()
        # ``fair_upfront`` is absent when QuantLib has none; the generated
        # accessor reads an absent field as 0.0, so presence is checked on
        # the vtable (field offset 8) and an absent value reports ``None``.
        fair_upfront_raw = cds_response.FairUpfront() if cds_response._tab.Offset(8) != 0 else None
        results.append(
            CdsResult(
                npv=float(cds_response.Npv()),
                fair_spread=float(fair_spread_raw) if fair_spread_raw is not None else None,
                fair_upfront=(float(fair_upfront_raw) if fair_upfront_raw is not None else None),
                protection_leg_npv=default_leg_npv,
                premium_leg_npv=float(cds_response.PremiumLegNpv()),
                extras={
                    # Pinned alongside the typed alias so callers that
                    # prefer the engine's own naming (``default_leg_npv``)
                    # don't need an extra rename layer.
                    "default_leg_npv": default_leg_npv,
                },
            )
        )
    return results


def decode_cds_request_wire(request_bytes: bytes) -> dict[str, Any]:
    """Decode the EXACT transmitted CDS request bytes into readable JSON.

    Reads the buffer with the generated FlatBuffers reader
    (``PriceCDSRequestT.InitFromPackedBuf``) so the result is provably derived
    from the bytes that went on the wire, then renders it JSON-safe via the
    shared :func:`serialize_fb_object`. Best-effort: a malformed buffer degrades
    to a marker dict, never raises. Mirrors ``decode_swap_ir_request_wire``.
    """

    try:
        request = PriceCDSRequestT.InitFromPackedBuf(request_bytes, 0)
    except Exception as exc:  # tracing is best-effort — never raise
        return {"__undecodable__": True, "exc_type": type(exc).__name__}
    return serialize_fb_object(request)


async def price_cds_batch(
    engine: EngineClient,
    batch: EngineBatch[CdsTrade],
    *,
    resolved: ResolvedMarketData,
) -> Sequence[CdsResult]:
    """The per-product translator injected into the ``execute`` runner.

    ``resolved`` is the route-captured :class:`ResolvedMarketData` the
    route's ``price_batch`` lambda binds; it carries the faithful discount curve
    + quotes + credit curve the request is assembled from.
    """

    request_bytes = build_cds_request(batch.trades, batch.shared_inputs, resolved=resolved)
    response_bytes = await engine.call(CDS_ENGINE_RPC, request_bytes)
    return decode_cds_response(response_bytes, expected_count=len(batch.trades))


async def price_cds_bundle(
    engine: EngineClient,
    items: Sequence[BundleItem[CdsTrade]],
    shared_inputs: Mapping[str, Any],
    *,
    max_trades: int | None = None,
    max_concurrency: int = DEFAULT_MAX_CONCURRENCY,
) -> list[CdsResult]:
    """Price CDS on several resolved markets, sharing engine requests.

    Each item carries its own discount + credit curves; compatible markets
    share a request (one ``credit.creditCurves`` registry keyed by id), every
    CDS keeps its own references. ``shared_inputs`` is what the route passes
    to :func:`price_cds_batch` (``as_of``). Results come back in input order.
    """

    def build(trades: Sequence[CdsTrade], market: ResolvedMarketData) -> tuple[EngineRpc, Any]:
        return CDS_ENGINE_RPC, build_cds_request_object(trades, shared_inputs, resolved=market)

    return await price_bundle(
        engine,
        items,
        build=build,
        trades_attr="cdsList",
        pack=pack_request,
        decode=lambda data, count, _rpc: decode_cds_response(data, expected_count=count),
        max_trades=max_trades,
        max_concurrency=max_concurrency,
    )


def _require_cds_trade_fields(body: Mapping[str, Any]) -> None:
    """Raise the typed 422 when a required economic field is absent/empty.

    The CDS schedule dates live in a nested ``schedule`` block; they are
    reported with a ``schedule.`` prefix so the client knows where the
    fix belongs.
    """

    missing = [field for field in _REQUIRED_CDS_FIELDS if body.get(field) in (None, "")]
    schedule_raw = body.get("schedule")
    schedule: Mapping[str, Any] = schedule_raw if isinstance(schedule_raw, Mapping) else {}
    missing.extend(
        f"schedule.{field}"
        for field in _REQUIRED_CDS_SCHEDULE_FIELDS
        if schedule.get(field) in (None, "")
    )
    if missing:
        raise CdsMissingTradeFieldsError(product="cds", missing_fields=missing)


def _build_cds_schedule(schedule_body_raw: Any) -> ScheduleT:  # noqa: ANN401 -- dynamic
    """Build the CDS :class:`Schedule` from the trade body's ``schedule`` block.

    The dates are required (checked by :func:`_require_cds_trade_fields`). The
    conventions are optional engine enum names under the same block
    (``calendar`` / ``frequency`` / ``convention`` /
    ``termination_date_convention`` / ``date_generation_rule`` /
    ``end_of_month``); absent ones take the ISDA-standard defaults this path
    always used (TARGET, Quarterly, Following / Unadjusted, TwentiethIMM, no
    EOM), an unknown one is the 422 ``invalid_trade_field``.
    """

    schedule_body: Mapping[str, Any] = (
        schedule_body_raw if isinstance(schedule_body_raw, Mapping) else {}
    )
    reject_unknown_keys(schedule_body, _CDS_SCHEDULE_KEYS, product=_PRODUCT, path="schedule.")
    effective_date = read_date(schedule_body, "effective_date", product=_PRODUCT, path="schedule.")
    termination_date = read_date(
        schedule_body, "termination_date", product=_PRODUCT, path="schedule."
    )
    check_dates_ordered(
        effective_date,
        termination_date,
        product=_PRODUCT,
        start_field="schedule.effective_date",
        end_field="schedule.termination_date",
    )
    calendar = require_enum(schedule_body, "calendar", Calendar, product=_PRODUCT, path="schedule.")
    return read_schedule(
        schedule_body,
        effective_date=effective_date,
        termination_date=termination_date,
        defaults=ScheduleDefaults(
            calendar=calendar,
            frequency=_CDS_SCHEDULE_DEFAULTS.frequency,
            convention=_CDS_SCHEDULE_DEFAULTS.convention,
            termination_date_convention=_CDS_SCHEDULE_DEFAULTS.termination_date_convention,
            date_generation_rule=_CDS_SCHEDULE_DEFAULTS.date_generation_rule,
        ),
        product=_PRODUCT,
        path="schedule.",
    )


def _build_one_cds(
    trade: CdsTrade,
    shared_inputs: Mapping[str, Any],
    *,
    discount_curve_id: str,
    credit_curve_id: str,
) -> PriceCDST:
    """Map one :class:`CdsTrade` to a :class:`PriceCDS` FB graph.

    The trade body is loose ``dict[str, Any]``; we look up
    each engine-side key with a sensible default. Both the top-level
    shape (``trade.cds["side"]``) and the engine-canonical nested
    shape (``trade.cds["cds"]["side"]``) are accepted — the saved
    CDS body that the portal eventually persists may use
    either.

    The ``discountingCurve`` / ``creditCurveId`` refs honour the resolved
    discount / credit-curve ids the translator placed in
    ``Pricing.rates.curves`` / ``Pricing.credit.credit_curves``,
    never ``CANONICAL_*``. ``model`` points at the default MidPoint cds model id
    (pure engine config).
    """

    body_root: Mapping[str, Any] = trade.cds or {}
    nested_cds = body_root.get("cds")
    body: Mapping[str, Any] = nested_cds if isinstance(nested_cds, Mapping) else body_root
    reject_unknown_keys(body, _CDS_KEYS, product=_PRODUCT)
    _require_cds_trade_fields(body)

    as_of = str(shared_inputs["as_of"])

    # Direction is required: a missing side used to price protection bought.
    side = require_enum(
        body,
        "side",
        ProtectionSide,
        product=_PRODUCT,
        allowed=("Buyer", "Seller"),
    )
    notional = read_number(body, "notional", product=_PRODUCT, positive=True)
    running_coupon = read_rate(body, "running_coupon", None, product=_PRODUCT)
    upfront_raw = body.get("upfront")
    upfront = read_rate(body, "upfront", _DEFAULT_UPFRONT, product=_PRODUCT)
    day_counter = read_enum(body, "day_counter", DayCounter, DayCounter.Actual360, product=_PRODUCT)
    bdc = read_enum(
        body,
        "business_day_convention",
        BusinessDayConvention,
        BusinessDayConvention.Following,
        product=_PRODUCT,
    )
    last_period_dc = read_enum(
        body, "last_period_day_counter", DayCounter, DayCounter.Actual360, product=_PRODUCT
    )
    settles_accrual = read_bool(body, "settles_accrual", True, product=_PRODUCT)
    pays_at_default_time = read_bool(body, "pays_at_default_time", True, product=_PRODUCT)
    rebates_accrual = read_bool(body, "rebates_accrual", True, product=_PRODUCT)
    cash_settlement_days = read_int(
        body, "cash_settlement_days", _DEFAULT_CASH_SETTLEMENT_DAYS, product=_PRODUCT, minimum=0
    )
    trade_date = (
        read_date(body, "trade_date", product=_PRODUCT)
        if body.get("trade_date") is not None
        else as_of
    )
    schedule = _build_cds_schedule(body.get("schedule"))
    # Protection start unless stated: the earlier of the schedule start and
    # ``as_of``. QuantLib requires ``protection_start <= schedule[0]`` (so a
    # seasoned CDS needs the schedule start; ``as_of`` made it unpriceable)
    # and a cash settlement on or after the protection start (so a
    # forward-starting CDS keeps ``as_of``).
    protection_start = (
        read_date(body, "protection_start", product=_PRODUCT)
        if body.get("protection_start") is not None
        else min(str(schedule.effectiveDate), as_of)
    )
    # The upfront payment date: when stated, used as is; otherwise left absent
    # so QuantLib settles the upfront at trade date + cash settlement days.
    # Dating it on ``as_of`` (the evaluation date) made QuantLib drop it from
    # the NPV.
    upfront_date = (
        read_date(body, "upfront_date", product=_PRODUCT)
        if body.get("upfront_date") is not None
        else None
    )
    # The engine selects the upfront-bearing CreditDefaultSwap constructor on
    # the *presence* of ``upfront``, so it is only emitted for a trade that
    # states one (an explicit 0 included) or an upfront date.
    has_upfront_leg = upfront_raw is not None or upfront_date is not None

    cds = CDST()
    cds.side = side
    cds.notional = notional
    cds.runningCoupon = running_coupon
    cds.schedule = schedule
    cds.upfront = upfront if has_upfront_leg else None
    cds.dayCounter = day_counter
    cds.businessDayConvention = bdc
    cds.settlesAccrual = settles_accrual
    cds.paysAtDefaultTime = pays_at_default_time
    cds.rebatesAccrual = rebates_accrual
    cds.protectionStart = protection_start
    cds.upfrontDate = upfront_date
    cds.lastPeriodDayCounter = last_period_dc
    cds.tradeDate = trade_date
    cds.cashSettlementDays = cash_settlement_days

    price_cds = PriceCDST()
    price_cds.cds = cds
    price_cds.discountingCurve = discount_curve_id
    price_cds.creditCurveId = credit_curve_id
    price_cds.model = DEFAULT_CDS_MODEL_ID
    return price_cds


__all__ = [
    "CDS_ENGINE_RPC",
    "build_cds_request",
    "decode_cds_response",
    "price_cds_batch",
]
