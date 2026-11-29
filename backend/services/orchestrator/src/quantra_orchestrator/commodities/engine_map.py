"""The one mapping between the commodity routes and the engine's commodity shapes.

Nothing else in the code base knows the field names of the engine's
``BuildCommodityCurves`` / ``PriceCommoditySwap`` requests and responses: the
routes hand platform bodies (:mod:`quantra_orchestrator.commodities.schemas`)
to this module and get engine objects (``*T``, packed by
:func:`quantra_common.engine_client.fb_json.pack`) and decoded engine JSON back.
The curve endpoint is a preview whose shape can still move; when it does, this
module is the place to change.

Requests go through :mod:`quantra_common.engine_client.fb_json` (the engine's
JSON shape, validated against the vendored engine schema, presence kept), so a
field the platform leaves out is absent on the wire exactly as over HTTP.

Refused builds: the engine answers a refused build with a sentence that starts
with the field path (``curves[0].average_quotes[1]: conflicts with ...``).
:func:`refusal_details` turns it into the platform's ``details``: the engine's
structured details when the engine sent them (``source: "engine"``), else a
best-effort parse of the sentence (``source: "parsed"``) that never fails; the
vocabulary is the engine's (``reason``: ``QuoteConflict``, ``RuleRequired``,
``FlatCannotResolve``, ``SmoothNotUnique``, ``MonthOutsideRange``,
``QuoteHasNoLiveMonth``, ``NonPositivePrice``, ``InterpolationRequired``,
``NoPricedMonth``, ``NotFinite``, ``InvalidInput``; spot builds
``DateOutsideRange``, ``NoPricedPoint``; basis contracts ``UnknownBase``,
``BaseNotContract``, ``BasisCycle``, ``BaseNotDetermined``, ``BasisAndPrice``,
``BasisOnExpiredMonth``) plus ``NotFound`` for the engine's 404 without
details, and ``field`` is the path in the platform's body
(``average_quotes[1]``, ``rule``, ``contract.months[13]``, ``basis.quotes[2]``,
``points[3]`` of a spot price). :func:`field_for_body` finishes the mapping
where the body is needed (a date or a month without a path, the base
reference of a basis curve).

Spot builds (``curves[].spot``) and basis contracts (``curves[].basis``) are
engine 0.17.0-commodities.3. Engine 0.17.0-commodities.4 adds basis spot
prices (``basis`` on a ``spot`` entry, quotes by date), spread quotes
(``versus_base`` on an average quote), one price per period on a futures leg
(``observation``), common pricing on a swap (``common_pricing``) and the
builds inside the swap request (``pricing.commodity.curve_builds``; the
response's ``quote_deltas`` and ``curve_builds``). Its messages name plain
field paths (``curves[0].contract.months[2]``,
``pricing.commodity.curve_builds[1].average_quotes[0]``,
``swaps[0].commodity_swap.leg2.periods[0] (...)``) and every refusal of both
endpoints carries ``details``; :func:`swap_refusal_details` maps a swap's.
"""

from __future__ import annotations

import json
import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any, Final

from quantra_common.engine_client._generated.quantra.Pricing import PricingT
from quantra_common.engine_client.fb_json import FbJsonError, decode, from_json
from quantra_orchestrator.commodities.schemas import (
    AverageQuote,
    CommodityContract,
    CommodityCurveBody,
    CommoditySwapLeg,
    FixedPrice,
    FuturesPrice,
    SpotAverageQuote,
    SpotPrice,
    SpotPriceBody,
)

BUILD_REQUEST: Final[str] = "BuildCommodityCurvesRequest"
BUILD_RESPONSE: Final[str] = "BuildCommodityCurvesResponse"
SWAP_REQUEST: Final[str] = "PriceCommoditySwapRequest"
SWAP_RESPONSE: Final[str] = "PriceCommoditySwapResponse"


class EngineShapeError(ValueError):
    """A platform body does not fit the engine schema (a calendar name it does not know, ...)."""

    def __init__(self, path: str, message: str) -> None:
        super().__init__(f"{path}: {message}")
        self.path = path
        self.message = message


def _from_json(table: str, value: Mapping[str, Any], *, field_prefix: str = "", **kw: Any) -> Any:  # noqa: ANN401
    try:
        return from_json(table, value, **kw)
    except FbJsonError as exc:
        path = exc.path if exc.path != "<root>" else ""
        raise EngineShapeError(f"{field_prefix}{path}".strip("."), exc.message) from exc


# ---------------------------------------------------------------------------
# Build request
# ---------------------------------------------------------------------------


def contract_json(contract: CommodityContract) -> dict[str, Any]:
    """The engine ``CommodityContractSpec`` of a platform contract (same fields).

    Linked prices must be resolved first (:mod:`.quotes`): the engine never
    sees a ``quote_id``.
    """

    for i, month in enumerate(contract.months):
        if month.quote_id is not None:
            raise EngineShapeError(
                f"contract.months[{i}].quote_id", "linked price not resolved before the engine call"
            )
    body = contract.model_dump(
        mode="json", exclude_none=True, exclude={"months": {"__all__": {"quote_id"}}}
    )
    if not body.get("pricing_holidays"):
        body.pop("pricing_holidays", None)
    if not body.get("fixings"):
        body.pop("fixings", None)
    return body


def _average_quote_json(
    quote: AverageQuote | SpotAverageQuote, discount_ids: Mapping[str, str], index: int
) -> dict[str, Any]:
    if getattr(quote, "quote_id", None) is not None or quote.price is None:
        raise EngineShapeError(
            f"average_quotes[{index}].quote_id", "linked price not resolved before the engine call"
        )
    body = quote.model_dump(
        mode="json",
        exclude_none=True,
        exclude={"discount_curve_id", "discounting_curve", "quote_id"},
    )
    if not body.get("versus_base"):
        body.pop("versus_base", None)
    if quote.discount_curve_id is not None:
        body["discounting_curve"] = discount_ids[str(quote.discount_curve_id)]
    elif quote.discounting_curve is not None:
        body["discounting_curve"] = quote.discounting_curve
    return body


def basis_json(curve: CommodityCurveBody, base_ids: Mapping[str, str]) -> dict[str, Any] | None:
    """The engine ``CommodityCurveBasis`` of a basis curve (``None`` for an outright curve).

    ``base_ids`` maps a stored base curve id (``basis.base_commodity_curve_id``)
    to the base's contract id (the engine names the base by contract id).
    """

    basis = curve.basis
    if basis is None:
        return None
    if basis.base_commodity_curve_id is not None:
        base = base_ids.get(str(basis.base_commodity_curve_id))
        if base is None:
            raise EngineShapeError(
                "basis.base_commodity_curve_id", "base curve not loaded before the engine call"
            )
    else:
        base = str(basis.base_contract_id)
    body: dict[str, Any] = {"base": base, "base_price": basis.base_price}
    for key in ("base_month_offset", "base_nearby", "base_roll_days_before_expiry"):
        value = getattr(basis, key)
        if value is not None:
            body[key] = value
    if basis.quotes:
        body["quotes"] = [q.model_dump(mode="json") for q in basis.quotes]
    return body


def curve_build_json(
    curve: CommodityCurveBody,
    discount_ids: Mapping[str, str],
    base_ids: Mapping[str, str] | None = None,
) -> dict[str, Any]:
    """One ``CommodityCurveBuild`` of the engine from a platform commodity curve.

    ``discount_ids`` maps a stored discount curve id (``average_quotes[].
    discount_curve_id``) to the curve's id on the wire; ``base_ids`` a stored
    base curve id to its contract id (basis curves).
    """

    body: dict[str, Any] = {"contract": contract_json(curve.contract)}
    basis = basis_json(curve, base_ids or {})
    if basis is not None:
        body["basis"] = basis
    if curve.average_quotes:
        body["average_quotes"] = [
            _average_quote_json(q, discount_ids, i) for i, q in enumerate(curve.average_quotes)
        ]
    if curve.rule is not None:
        body["rule"] = curve.rule
    if curve.interpolation is not None:
        body["interpolation"] = curve.interpolation
    if curve.extrapolate_flat:
        body["extrapolate_flat"] = True
    return body


def spot_basis_json(spot: SpotPriceBody, base_ids: Mapping[str, str]) -> dict[str, Any] | None:
    """The engine ``CommodityCurveBasis`` of a basis spot price (``None`` for an outright one).

    ``base_ids`` maps a stored base spot price id (``basis.base_commodity_spot_price_id``)
    to the base's engine id (its name). Quotes by ``date``; no ``base_price``.
    """

    basis = spot.basis
    if basis is None:
        return None
    if basis.base_commodity_spot_price_id is not None:
        base = base_ids.get(str(basis.base_commodity_spot_price_id))
        if base is None:
            raise EngineShapeError(
                "basis.base_commodity_spot_price_id",
                "base spot price not loaded before the engine call",
            )
    else:
        base = str(basis.base_spot_id)
    body: dict[str, Any] = {"base": base}
    if basis.quotes:
        body["quotes"] = [q.model_dump(mode="json") for q in basis.quotes]
    return body


def spot_build_json(
    spot: SpotPriceBody,
    discount_ids: Mapping[str, str],
    base_ids: Mapping[str, str] | None = None,
) -> dict[str, Any]:
    """One ``CommodityCurveBuild`` with ``spot``: the points without a price are built.

    The spot's own ``interpolation`` reads it; no build-level
    ``interpolation``, no ``nearby`` / roll on its quotes (the engine's 400s;
    the platform refuses them first, :func:`.schemas.check_spot_quotes`).
    """

    body: dict[str, Any] = {"spot": spot_json(spot)}
    basis = spot_basis_json(spot, base_ids or {})
    if basis is not None:
        body["basis"] = basis
    if spot.average_quotes:
        body["average_quotes"] = [
            _average_quote_json(q, discount_ids, i) for i, q in enumerate(spot.average_quotes)
        ]
    if spot.rule is not None:
        body["rule"] = spot.rule
    return body


def build_entry_json(
    entry: CommodityCurveBody | SpotPriceBody,
    discount_ids: Mapping[str, str],
    base_ids: Mapping[str, str] | None = None,
    spot_base_ids: Mapping[str, str] | None = None,
) -> dict[str, Any]:
    """One ``CommodityCurveBuild`` (contract or spot) of a platform entity."""

    if isinstance(entry, CommodityCurveBody):
        return curve_build_json(entry, discount_ids, base_ids)
    return spot_build_json(entry, discount_ids, spot_base_ids)


def build_request(
    curves: Sequence[dict[str, Any]], *, pricing: PricingT, include_details: bool
) -> Any:  # noqa: ANN401 -- a generated *T object
    """The ``BuildCommodityCurvesRequest`` for already-mapped builds (:func:`curve_build_json`)."""

    body: dict[str, Any] = {"curves": list(curves)}
    if include_details:
        body["include_details"] = True
    return _from_json(BUILD_REQUEST, body, objects={"pricing": pricing})


def decode_build_response(response: bytes) -> list[dict[str, Any]]:
    """The engine's built curves (``{contract | spot, report}`` each), in request order."""

    decoded = decode(BUILD_RESPONSE, response)
    curves = decoded.get("curves")
    return list(curves) if isinstance(curves, list) else []


def calendar_overrides(overrides: Sequence[Any]) -> list[Any]:
    """``Pricing.calendar_overrides`` objects from platform overrides."""

    out: list[Any] = []
    for i, override in enumerate(overrides):
        body = override.model_dump(mode="json")
        for key in ("added_holidays", "removed_holidays"):
            if not body.get(key):
                body.pop(key, None)
        out.append(_from_json("CalendarOverride", body, field_prefix=f"calendar_overrides[{i}]."))
    return out


# ---------------------------------------------------------------------------
# Swap request
# ---------------------------------------------------------------------------


def spot_json(spot: SpotPriceBody) -> dict[str, Any]:
    """The engine ``CommoditySpotSpec`` of a platform spot price (engine id = name).

    A point without a price is sent without one (a point to build).
    """

    body: dict[str, Any] = {
        "id": spot.name,
        "pricing_calendar": spot.pricing_calendar,
        "interpolation": spot.interpolation,
        "points": [p.model_dump(mode="json", exclude_none=True) for p in spot.points],
    }
    if spot.pricing_holidays:
        body["pricing_holidays"] = list(spot.pricing_holidays)
    if spot.extrapolate_flat:
        body["extrapolate_flat"] = True
    if spot.fixings:
        body["fixings"] = [f.model_dump(mode="json") for f in spot.fixings]
    return body


@dataclass(frozen=True, slots=True)
class LegRefs:
    """Wire ids of a leg's market references (resolved by the route)."""

    discounting_curve: str
    contract_id: str | None = None
    spot_id: str | None = None


def leg_json(leg: CommoditySwapLeg, refs: LegRefs) -> dict[str, Any]:
    """One engine ``CommoditySwapLeg``."""

    price: dict[str, Any]
    if isinstance(leg.price, FixedPrice):
        price = leg.price.model_dump(mode="json", exclude_none=True)
    elif isinstance(leg.price, FuturesPrice):
        price = {"contract_id": refs.contract_id}
        for key in ("nearby", "roll_days_before_expiry"):
            value = getattr(leg.price, key)
            if value is not None:
                price[key] = value
        price["spread"] = leg.price.spread
        if leg.price.observation is not None:
            price["observation"] = leg.price.observation
    else:
        assert isinstance(leg.price, SpotPrice)
        price = {"spot_id": refs.spot_id, "spread": leg.price.spread}
    return {
        "pay_receive": leg.pay_receive,
        "periods": leg.periods.model_dump(mode="json", exclude_none=True),
        "quantity": leg.quantity.model_dump(mode="json", exclude_none=True),
        "price_type": leg.price_type,
        "price": price,
        "payment_calendar": leg.payment_calendar,
        "payment_lag": leg.payment_lag,
        "payment_convention": leg.payment_convention,
        "discounting_curve": refs.discounting_curve,
    }


def commodity_market(
    contracts: Sequence[dict[str, Any]],
    spots: Sequence[dict[str, Any]],
    curve_builds: Sequence[dict[str, Any]] = (),
) -> Any:  # noqa: ANN401 -- a generated *T object
    """``Pricing.commodity``: finished contracts / spot specs and entries to build.

    ``curve_builds`` (engine 0.17.0-commodities.4) are ``CommodityCurveBuild``
    entries (:func:`build_entry_json`) the engine builds and registers before
    pricing; an id must not appear both as a build and as a finished entry.
    """

    body: dict[str, Any] = {}
    if contracts:
        body["contracts"] = list(contracts)
    if spots:
        body["spot_prices"] = list(spots)
    if curve_builds:
        body["curve_builds"] = list(curve_builds)
    return _from_json("CommodityMarketData", body, field_prefix="pricing.commodity.")


def swap_request(
    leg1: dict[str, Any],
    leg2: dict[str, Any],
    *,
    pricing: PricingT,
    include_flows: bool,
    include_observations: bool,
    common_pricing: bool = False,
) -> Any:  # noqa: ANN401 -- a generated *T object
    swap: dict[str, Any] = {"leg1": leg1, "leg2": leg2}
    if common_pricing:
        swap["common_pricing"] = True
    body: dict[str, Any] = {"swaps": [{"commodity_swap": swap}]}
    if include_flows:
        body["include_flows"] = True
    if include_observations:
        body["include_observations"] = True
    return _from_json(SWAP_REQUEST, body, objects={"pricing": pricing})


def swaps_request(
    swaps: Sequence[tuple[dict[str, Any], dict[str, Any], bool]],
    *,
    pricing: PricingT,
    include_flows: bool,
    include_observations: bool,
) -> Any:  # noqa: ANN401 -- a generated *T object
    """:func:`swap_request` with several swaps ``(leg1, leg2, common_pricing)`` on one market.

    One swap gives exactly :func:`swap_request`'s request.
    """

    entries: list[dict[str, Any]] = []
    for leg1, leg2, common_pricing in swaps:
        swap: dict[str, Any] = {"leg1": leg1, "leg2": leg2}
        if common_pricing:
            swap["common_pricing"] = True
        entries.append({"commodity_swap": swap})
    body: dict[str, Any] = {"swaps": entries}
    if include_flows:
        body["include_flows"] = True
    if include_observations:
        body["include_observations"] = True
    return _from_json(SWAP_REQUEST, body, objects={"pricing": pricing})


def decode_swap_responses(response: bytes) -> list[dict[str, Any]]:
    """Every swap of a ``PriceCommoditySwapResponse`` (engine JSON), in request order.

    Each carries the root ``curve_builds`` under ``__curve_builds__`` (see
    :func:`decode_swap_response`).
    """

    decoded = decode(SWAP_RESPONSE, response)
    swaps = decoded.get("swaps")
    if not isinstance(swaps, list) or not swaps:
        msg = "decode_commodity_swap: the engine returned no swap"
        raise ValueError(msg)
    builds = decoded.get("curve_builds")
    out: list[dict[str, Any]] = []
    for item in swaps:
        one: dict[str, Any] = dict(item)
        one[CURVE_BUILDS_KEY] = list(builds) if isinstance(builds, list) else []
        out.append(one)
    return out


def decode_swap_response(response: bytes) -> dict[str, Any]:
    """The first (only) swap of a ``PriceCommoditySwapResponse``, engine JSON.

    With ``pricing.commodity.curve_builds`` the response root's
    ``curve_builds`` (one summary per entry) is returned under the swap's
    ``__curve_builds__`` key.
    """

    decoded = decode(SWAP_RESPONSE, response)
    swaps = decoded.get("swaps")
    if not isinstance(swaps, list) or not swaps:
        msg = "decode_commodity_swap: the engine returned no swap"
        raise ValueError(msg)
    first: dict[str, Any] = dict(swaps[0])
    builds = decoded.get("curve_builds")
    first[CURVE_BUILDS_KEY] = list(builds) if isinstance(builds, list) else []
    return first


#: Key under which :func:`decode_swap_response` returns the root ``curve_builds``.
CURVE_BUILDS_KEY: Final[str] = "__curve_builds__"

_ENTRY_PREFIX: Final[re.Pattern[str]] = re.compile(
    r"^(?:curves|pricing\.commodity\.curve_builds)\[(\d+)\]"
)


def engine_path_to_field(path: str) -> str:
    """Engine path -> body field.

    ``swaps[0].commodity_swap.leg1.x`` -> ``leg1.x``; ``curves[2].average_quotes[0]``
    and ``pricing.commodity.curve_builds[2].average_quotes[0]`` -> ``average_quotes[0]``.
    """

    out = re.sub(r"^swaps\[\d+\]\.commodity_swap\.?", "", path)
    return re.sub(r"^(?:curves|pricing\.commodity\.curve_builds)\[\d+\]\.?", "", out)


def entry_index(path: object) -> int | None:
    """The build entry a path is about (``curves[i]`` / ``...curve_builds[i]``), else None."""

    if not isinstance(path, str):
        return None
    match = _ENTRY_PREFIX.match(path)
    return int(match.group(1)) if match else None


# ---------------------------------------------------------------------------
# Refused builds -> details
# ---------------------------------------------------------------------------

KNOWN_REASONS: Final[frozenset[str]] = frozenset(
    {
        "QuoteConflict",
        "RuleRequired",
        "FlatCannotResolve",
        "SmoothNotUnique",
        "MonthOutsideRange",
        "QuoteHasNoLiveMonth",
        "NonPositivePrice",
        "InterpolationRequired",
        "NoPricedMonth",
        "NotFinite",
        "InvalidInput",
        # 0.17.0-commodities.3: spot builds and basis contracts.
        "DateOutsideRange",
        "NoPricedPoint",
        "UnknownBase",
        "BaseNotContract",
        "BasisCycle",
        "BaseNotDetermined",
        "BasisAndPrice",
        "BasisOnExpiredMonth",
        # 0.17.0-commodities.4: basis spot prices; the swap pricer's refusals on a
        # quote's days and an unknown discounting curve of a build.
        "BaseNotSpot",
        "MissingFixing",
        "MonthWithoutPrice",
        "MonthNotListed",
        "NoPricingDay",
        "UnknownDiscountingCurve",
    }
)

SWAP_REASONS: Final[frozenset[str]] = frozenset(
    {
        "MissingFixing",
        "MonthWithoutPrice",
        "MonthNotListed",
        "DateOutsidePoints",
        "NoPricingDay",
        "NoCommonPricingDay",
        "UnknownContract",
        "UnknownSpotPrice",
        "UnknownDiscountingCurve",
        "NotFinite",
        "InvalidInput",
    }
)
"""The swap pricer's ``reason`` vocabulary (``/price-commodity-swap`` "Rejected requests")."""
"""The engine's ``reason`` vocabulary (``docs/http-api.md`` "Refused builds: details")."""

#: The gRPC trailing-metadata key the engine sends the details in (JSON, UTF-8).
DETAILS_TRAILER: Final[str] = "quantra-error-details-bin"

_NUM: Final[str] = r"(-?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?)"
_MONTH_RE: Final[re.Pattern[str]] = re.compile(r"\b(\d{4}-\d{2})\b(?!-)")
_CURVE_PREFIX: Final[re.Pattern[str]] = re.compile(
    r"^(?:curves|pricing\.commodity\.curve_builds)\[(\d+)\](?:\.|:\s*)"
)
_LEADING_PATH: Final[re.Pattern[str]] = re.compile(
    r"^((?:contract|spot|basis|average_quotes|interpolation|extrapolate_flat|rule)"
    r"(?:\[\d+\]|\.[a-z_]+(?:\[\d+\])?)*)"
)
_CONFLICT: Final[re.Pattern[str]] = re.compile(
    rf"conflicts with the other quotes: they imply {_NUM}, it quotes {_NUM}, a gap of {_NUM}"
    r"(?: \(it is determined by ([^)]*)\))?"
)


def _months_in(text: str) -> list[str]:
    return list(dict.fromkeys(_MONTH_RE.findall(text)))


def _depends_on(names: str) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for raw in names.split(","):
        name = raw.strip()
        quote = re.fullmatch(r"average_quotes\[(\d+)\]", name)
        if quote:
            out.append({"average_quote": int(quote.group(1))})
        elif re.fullmatch(r"\d{4}-\d{2}", name):
            out.append({"month": name})
        elif re.fullmatch(r"\d{4}-\d{2}-\d{2}", name):
            out.append({"date": name})
        elif name:
            out.append({"name": name})
    return out


def _strip_engine_prefix(message: str) -> str:
    """Drop the transport's wrapping (``engine RPC failed: CODE (...)``) if present."""

    match = re.match(r"^engine RPC failed: [A-Z_]+ \((.*)\)$", message, flags=re.DOTALL)
    return match.group(1) if match else message


def _field_from_path(path: str) -> str:
    """Engine path (relative to the entry) -> portal field.

    ``contract.months[2].last_trade_date`` stays; a spot's fields are
    top-level in the platform's spot body: ``spot.points[3].price`` ->
    ``points[3].price``. A period inside a quote names the quote's row
    (:func:`_row_field`).
    """

    return re.sub(r"^spot\.?", "", path)


def _row_field(field: str) -> str:
    """A sentence about one field of a quote / month / point / basis quote points at the row."""

    row = re.match(
        r"^(average_quotes\[\d+\]|contract\.months\[\d+\]|points\[\d+\]|basis\.quotes\[\d+\])",
        field,
    )
    return row.group(1) if row else field


def _engine_details(engine_details: Mapping[str, Any]) -> dict[str, Any]:
    out: dict[str, Any] = {"source": "engine", **dict(engine_details)}
    reason = engine_details.get("reason")
    if not isinstance(reason, str) or not reason:
        out["reason"] = "InvalidInput"
    path = engine_details.get("path")
    if isinstance(path, str) and path:
        out["field"] = _row_field(_field_from_path(engine_path_to_field(path)))
    elif isinstance(engine_details.get("average_quote"), int):
        out["field"] = f"average_quotes[{engine_details['average_quote']}]"
    elif isinstance(engine_details.get("month_index"), int):
        out["field"] = f"contract.months[{engine_details['month_index']}]"
    elif reason in {"RuleRequired", "FlatCannotResolve", "SmoothNotUnique"}:
        out["field"] = "rule"
    elif reason == "BasisCycle":
        out["field"] = "basis"
    curve = engine_details.get("curve")
    if not isinstance(curve, int):
        curve = entry_index(path)
        if curve is not None:
            out["curve"] = curve
    if "path" not in out and isinstance(curve, int):
        out["path"] = f"curves[{curve}]"
    return out


def refusal_details(  # noqa: PLR0912, PLR0915 -- one branch per engine sentence
    message: str,
    *,
    not_found: bool = False,
    engine_details: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    """The ``details`` entry of a refused build. Never raises.

    ``engine_details`` (the engine's structured object, when the transport
    carried one with a known ``reason``) wins; otherwise the sentence is
    parsed. Unparsed sentences give ``reason: "InvalidInput"`` (or
    ``"NotFound"``) with the leading field path when there is one.
    """

    text = _strip_engine_prefix(message).strip()
    if engine_details:
        try:
            out = _engine_details(engine_details)
        except Exception:
            out = None
        if out is not None:
            if not_found and out.get("reason") == "InvalidInput":
                out["reason"] = "NotFound"
            out.setdefault("message", text)
            return out

    details: dict[str, Any] = {"source": "parsed", "message": text}
    try:
        rest = text
        prefix = _CURVE_PREFIX.match(rest)
        if prefix:
            details["curve"] = int(prefix.group(1))
            rest = rest[prefix.end() :]
        lead = _LEADING_PATH.match(rest)
        engine_path = lead.group(1) if lead else ""
        if engine_path:
            details["path"] = (
                f"curves[{details['curve']}].{engine_path}" if "curve" in details else engine_path
            )
            details["field"] = _row_field(_field_from_path(engine_path))
        quote = re.match(r"^average_quotes\[(\d+)\]", engine_path)
        if quote:
            details["average_quote"] = int(quote.group(1))
        month_ix = re.search(r"months\[(\d+)\]", engine_path)

        conflict = _CONFLICT.search(rest)
        if not_found:
            details["reason"] = "NotFound"
        elif conflict:
            details["reason"] = "QuoteConflict"
            details["implied_value"] = float(conflict.group(1))
            details["quoted_value"] = float(conflict.group(2))
            details["gap"] = float(conflict.group(3))
            if conflict.group(4):
                details["depends_on"] = _depends_on(conflict.group(4))
        elif rest.startswith("rule is required"):
            details["reason"] = "RuleRequired"
            details["field"] = "rule"
            body = rest.split("do not determine", 1)[-1].split("(", 1)[0]
            details["months"] = _months_in(body)
        elif rest.startswith("rule Flat cannot resolve"):
            details["reason"] = "FlatCannotResolve"
            details["field"] = "rule"
            leaves = re.search(r"still leaves (.*) undetermined", rest)
            if leaves:
                details["months"] = _months_in(leaves.group(1))
            else:
                lost = re.search(r"touched by the same quotes, (.*) is no longer repriced", rest)
                if lost:
                    details["depends_on"] = _depends_on(lost.group(1))
                gap = re.search(rf"\(gap {_NUM}\)", rest)
                if gap:
                    details["gap"] = float(gap.group(1))
        elif rest.startswith("rule Smooth has no unique solution"):
            details["reason"] = "SmoothNotUnique"
            details["field"] = "rule"
            free = re.search(r"the quotes leave (.*?) free", rest)
            details["months"] = _months_in(free.group(1)) if free else []
        elif "quoted live month" in rest and "extrapolate_flat is false" in rest:
            details["reason"] = "MonthOutsideRange"
            details["months"] = _months_in(rest.split(":", 1)[0])
            if details["months"]:
                details["month"] = details["months"][0]
            if month_ix:
                details["month_index"] = int(month_ix.group(1))
        elif re.search(r"must be > 0 for interpolation LogLinear", rest):
            details["reason"] = "NonPositivePrice"
            details["months"] = _months_in(rest.split(":", 1)[0])
            if details["months"]:
                details["month"] = details["months"][0]
            if month_ix:
                details["month_index"] = int(month_ix.group(1))
        elif quote and "no live month" in rest:
            details["reason"] = "QuoteHasNoLiveMonth"
        elif rest.startswith("interpolation is required"):
            details["reason"] = "InterpolationRequired"
            details["field"] = "interpolation"
            inner = re.search(r"live months without a price \(([^)]*)\)", rest)
            details["months"] = _months_in(inner.group(1)) if inner else []
        elif "no live month has a price" in rest:
            details["reason"] = "NoPricedMonth"
            details["months"] = _months_in(rest.split("so", 1)[-1])
        elif "is not finite" in rest and month_ix:
            details["reason"] = "NotFinite"
            details["months"] = _months_in(rest.split(":", 1)[0])
            if details["months"]:
                details["month"] = details["months"][0]
        else:
            details["reason"] = "InvalidInput"
    except Exception:
        details.setdefault("reason", "InvalidInput")
    return details


_ROW_FIELD: Final[re.Pattern[str]] = re.compile(
    r"^(average_quotes|contract\.months|points|basis\.quotes)\[\d+\]$"
)


def field_for_body(  # noqa: PLR0911, PLR0912 -- one branch per body / reason
    details: dict[str, Any], body: CommodityCurveBody | SpotPriceBody
) -> None:
    """Finish ``details["field"]`` with the platform body the refusal is about. Never raises.

    * a basis curve's base reference (``basis.base``, ``UnknownBase``,
      ``BaseNotContract``) -> ``basis.base_commodity_curve_id`` (stored) or
      ``basis.base_contract_id`` (inline);
    * ``BasisAndPrice`` / ``BasisOnExpiredMonth`` -> the basis quote of the
      month (``basis.quotes[i]``);
    * otherwise, when the engine named no field: a spot's ``date`` /
      ``dates[0]`` -> the point on that date (``points[i]``), else the average
      quote; a contract's ``month`` (also when the field is only ``contract``
      or ``basis``) -> ``contract.months[i]``.
    """

    try:
        reason = details.get("reason")
        field = details.get("field")
        if isinstance(body, CommodityCurveBody) and body.basis is not None:
            ref = (
                "basis.base_commodity_curve_id"
                if body.basis.base_commodity_curve_id is not None
                else "basis.base_contract_id"
            )
            if field == "basis.base" or reason in {"UnknownBase", "BaseNotContract"}:
                details["field"] = ref
                return
            month = details.get("month")
            if reason in {"BasisAndPrice", "BasisOnExpiredMonth"} and isinstance(month, str):
                for i, quote in enumerate(body.basis.quotes):
                    if quote.month == month:
                        details["field"] = f"basis.quotes[{i}]"
                        return
        if isinstance(body, SpotPriceBody) and body.basis is not None:
            ref = (
                "basis.base_commodity_spot_price_id"
                if body.basis.base_commodity_spot_price_id is not None
                else "basis.base_spot_id"
            )
            if field == "basis.base" or reason in {
                "UnknownBase",
                "BaseNotSpot",
                "BaseNotContract",
                "BasisCycle",
            }:
                details["field"] = ref
                return
            day = details.get("date")
            if reason in {"BasisAndPrice", "BasisOnExpiredMonth"} and isinstance(day, str):
                for i, squote in enumerate(body.basis.quotes):
                    if squote.date == day:
                        details["field"] = f"basis.quotes[{i}]"
                        return
        if isinstance(field, str) and _ROW_FIELD.match(field):
            return
        if isinstance(body, SpotPriceBody):
            if field:  # the engine named a field (``points``, ``interpolation``, ...)
                return
            dates = details.get("dates")
            day = details.get("date") or (dates[0] if isinstance(dates, list) and dates else None)
            if isinstance(day, str):
                for i, point in enumerate(body.points):
                    if point.date == day:
                        details["field"] = f"points[{i}]"
                        return
            quote_index = details.get("average_quote")
            if isinstance(quote_index, int):
                details["field"] = f"average_quotes[{quote_index}]"
            return
        month = details.get("month")
        if isinstance(month, str) and field in (None, "", "contract", "basis"):
            for i, row in enumerate(body.contract.months):
                if row.month == month:
                    details["field"] = f"contract.months[{i}]"
                    return
    except Exception:  # noqa: S110 -- best effort, never fails a refusal
        pass


_SWAP_FIELD_KEYS: Final[tuple[str, ...]] = ("date", "month", "contract_id", "spot_id")

# ``common_pricing needs two floating legs (leg1 is fixed)`` /
# ``common_pricing needs pricing days on both legs; leg2 reads one price per period``
_COMMON_FIXED: Final[re.Pattern[str]] = re.compile(r"\(leg([12]) is fixed\)")
_COMMON_ONE_PRICE: Final[re.Pattern[str]] = re.compile(r"\bleg([12]) reads one price per period")
_CONTRACT_NAMED: Final[re.Pattern[str]] = re.compile(r"commodity contract '([^']+)'")
_PRICING_DAY: Final[re.Pattern[str]] = re.compile(r"pricing day (\d{4}-\d{2}-\d{2})")
_NOT_LISTED: Final[re.Pattern[str]] = re.compile(r"does not list (\d{4}-\d{2})\b")
_NEEDS_NEARBY: Final[re.Pattern[str]] = re.compile(
    r"needs nearby (\d+) after the last listed month (\d{4}-\d{2})\b"
)


def common_pricing_leg(fixed: tuple[bool, bool], one_price: tuple[bool, bool]) -> dict[str, str]:
    """The leg a ``common_pricing`` refusal is about, from the trade (the engine's order).

    The engine checks a fixed leg first (leg1 before leg2), then a leg that
    reads one price per period. ``{}`` when neither applies.
    """

    for flags, cause in ((fixed, "fixed"), (one_price, "one_price_per_period")):
        for i, flag in enumerate(flags):
            if flag:
                return _common_pricing_leg(f"leg{i + 1}", cause)
    return {}


def _common_pricing_leg(leg: str, cause: str) -> dict[str, str]:
    leg_field = f"{leg}.price_type" if cause == "fixed" else f"{leg}.price.observation"
    return {"leg": leg, "leg_field": leg_field, "leg_cause": cause}


def _swap_sentence_data(text: str, out: dict[str, Any]) -> None:
    """Data the engine's sentence names and its details may lack (never overrides them).

    * ``common_pricing``: the leg that makes it impossible (``leg``,
      ``leg_field``, ``leg_cause`` = ``fixed`` | ``one_price_per_period``);
    * ``MonthNotListed`` and the other reads: ``contract_id``, ``date``;
      one price per period: the ``month`` not listed; a nearby past the
      listing: ``nearby`` and ``last_listed_month`` (the month the read needs
      is not listed, so there is no ``month``).
    """

    if out.get("field") == "common_pricing" and "leg" not in out:
        fixed = _COMMON_FIXED.search(text)
        one = _COMMON_ONE_PRICE.search(text)
        if fixed:
            out.update(_common_pricing_leg(f"leg{fixed.group(1)}", "fixed"))
        elif one:
            out.update(_common_pricing_leg(f"leg{one.group(1)}", "one_price_per_period"))
    contract = _CONTRACT_NAMED.search(text)
    if contract and not out.get("contract_id"):
        out["contract_id"] = contract.group(1)
    day = _PRICING_DAY.search(text)
    if day and not out.get("date"):
        out["date"] = day.group(1)
    if out.get("reason") == "MonthNotListed" or (
        out.get("reason") == "InvalidInput"
        and (_NOT_LISTED.search(text) or _NEEDS_NEARBY.search(text))
    ):
        listed = _NOT_LISTED.search(text)
        if listed and not out.get("month"):
            out["month"] = listed.group(1)
        nearby = _NEEDS_NEARBY.search(text)
        if nearby:
            out.setdefault("nearby", int(nearby.group(1)))
            out.setdefault("last_listed_month", nearby.group(2))
        if out.get("source") == "parsed":
            out["reason"] = "MonthNotListed"


def swap_refusal_details(
    message: str, *, engine_details: Mapping[str, Any] | None = None, not_found: bool = False
) -> dict[str, Any]:
    """The ``details`` entry of a refused swap (``/price-commodity-swap``). Never raises.

    ``field`` is the path in the platform's swap body: ``swaps[0].commodity_swap.leg2.periods[3]``
    -> ``leg2.periods[3]``; ``...price.contract_id`` -> ``...price.commodity_curve_id``;
    ``...discounting_curve`` -> ``...discount_curve_id`` (the platform names the
    stored entity; the route refines inline references). A refusal about a
    finished spot price (``pricing.commodity.spot_prices[i]...``) keeps the
    engine path and names the row of the spot price (``points[2]``).
    """

    text = _strip_engine_prefix(message).strip()
    out: dict[str, Any] = {"source": "engine" if engine_details else "parsed", "message": text}
    try:
        if engine_details:
            out.update(dict(engine_details))
        path = out.get("path")
        if not isinstance(path, str) or not path:
            lead = re.match(
                r"^((?:swaps\[\d+\]\.commodity_swap|pricing\.commodity)[\w.\[\]]*)", text
            )
            path = lead.group(1) if lead else ""
            if path:
                out["path"] = path
        reason = out.get("reason")
        if not isinstance(reason, str) or not reason:
            out["reason"] = "NotFound" if not_found else "InvalidInput"
        spot_row = re.match(r"^pricing\.commodity\.spot_prices\[(\d+)\]\.?(.*)$", path)
        if spot_row:
            out["spot_entry"] = int(spot_row.group(1))
            out["field"] = _row_field(spot_row.group(2)) if spot_row.group(2) else ""
            return out
        field = engine_path_to_field(path) if path.startswith("swaps[") else ""
        field = re.sub(r"\.price\.contract_id$", ".price.commodity_curve_id", field)
        field = re.sub(r"\.price\.spot_id$", ".price.spot_price_id", field)
        field = re.sub(r"\.discounting_curve$", ".discount_curve_id", field)
        if field:
            out["field"] = field
        index = re.search(r"\.periods\[(\d+)\]", field)
        if index:
            out["period_index"] = int(index.group(1))
        period = re.search(r"\((\d{4}-\d{2}-\d{2}) to (\d{4}-\d{2}-\d{2})\)", text)
        if period:
            out["period"] = {"start_date": period.group(1), "end_date": period.group(2)}
        _swap_sentence_data(text, out)
    except Exception:  # noqa: S110 -- best effort, never fails a refusal
        pass
    return out


def is_swap_refusal(details: Mapping[str, Any] | None, message: str) -> bool:
    """True when an engine error of the swap endpoint is about the swap, not a build entry."""

    text = _strip_engine_prefix(message).strip()
    if details:
        if isinstance(details.get("curve"), int):
            return False
        path = details.get("path")
        if isinstance(path, str) and path:
            return entry_index(path) is None
        if "swap" in details:
            return True
    return entry_index(text) is None


def refusal_message(message: str) -> str:
    """The engine's sentence, without the transport's wrapping."""

    return _strip_engine_prefix(message).strip()


def engine_details_from_trailer(raw: bytes | str | None) -> dict[str, Any] | None:
    """The engine's structured error details, if the transport carried a JSON object.

    Accepts the JSON error body (``{"details": {...}}``) or the details object
    itself (with a ``reason`` or a ``path``). Anything else is ``None`` (the
    caller parses the sentence). No tolerance: a conflict is always refused.
    """

    if raw is None:
        return None
    data = raw if isinstance(raw, bytes | bytearray) else raw.encode("utf-8", "replace")
    value: Any = None
    # The whole value, else the outermost JSON object embedded in it (a binary
    # status message can wrap the JSON text).
    for candidate in (data, data[data.find(b"{") : data.rfind(b"}") + 1]):
        if not candidate:
            continue
        try:
            value = json.loads(candidate.decode("utf-8"))
            break
        except (UnicodeDecodeError, ValueError):
            continue
    if isinstance(value, dict) and isinstance(value.get("details"), dict):
        value = value["details"]
    if isinstance(value, dict) and ("reason" in value or "path" in value):
        return value
    return None


__all__ = [
    "BUILD_REQUEST",
    "BUILD_RESPONSE",
    "CURVE_BUILDS_KEY",
    "DETAILS_TRAILER",
    "KNOWN_REASONS",
    "SWAP_REASONS",
    "SWAP_REQUEST",
    "SWAP_RESPONSE",
    "EngineShapeError",
    "LegRefs",
    "basis_json",
    "build_entry_json",
    "build_request",
    "calendar_overrides",
    "commodity_market",
    "common_pricing_leg",
    "contract_json",
    "curve_build_json",
    "decode_build_response",
    "decode_swap_response",
    "decode_swap_responses",
    "engine_details_from_trailer",
    "engine_path_to_field",
    "entry_index",
    "field_for_body",
    "is_swap_refusal",
    "leg_json",
    "refusal_details",
    "refusal_message",
    "spot_basis_json",
    "spot_build_json",
    "spot_json",
    "swap_refusal_details",
    "swap_request",
    "swaps_request",
]
