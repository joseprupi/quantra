"""Many trades on different market inputs in one engine request ("market bundles").

The per-product ``price_<product>_batch`` callables price a batch of trades on
ONE resolved market (one curve set, one float index, one surface...). A book
holds trades on several markets: EUR swaps on Euribor 6M next to EUR swaps on
ESTR next to USD swaps on SOFR. Each market alone would be its own engine
request. The engine does not need that: its ``Pricing`` block is a registry of
curves, indices, surfaces and models keyed by id, and every trade names the ids
it uses. So the ``Pricing`` blocks of several markets can be merged into one,
and their trades sent together.

This module is the product-agnostic part:

* :class:`BundleItem` pairs a trade with the :class:`ResolvedMarketData` it is
  priced on (the market the product route would resolve for it).
* :func:`plan_bundle_requests` builds one request per market with the
  product's own request builder (the exact objects the single-market path
  sends), merges the ``Pricing`` blocks of markets that can share a request,
  chunks the trades, and returns the requests to send.
* :func:`run_bundle_requests` sends them through :func:`execute` (bounded
  concurrency) and maps each result back to its trade's input position.

Merging never changes what a trade is priced on: two markets share a request
only when every id they both register (curve, index, swap index, surface,
model, credit curve, quote) has the same definition in both, the scalar
settings agree (as-of and settlement dates, pricing options, flags such as
``include_flows``) and they go to the same engine RPC. Otherwise they go in
separate requests. A request holding a single market is byte-identical to the
one the single-market path builds.

Failure semantics are the engine's: one refused trade fails its whole request
(and so every trade bundled with it).
"""

from __future__ import annotations

import copy
import time
from collections.abc import Callable, Sequence
from contextvars import ContextVar
from dataclasses import dataclass, field
from typing import Any, Final

import flatbuffers

from quantra_common.engine_client import EngineClient, EngineRpc
from quantra_orchestrator.pricing._translator import ResolvedMarketData
from quantra_orchestrator.pricing.concurrency import (
    DEFAULT_MAX_CONCURRENCY,
    EngineBatch,
    OneTradePerCall,
    execute,
)
from quantra_orchestrator.tracing.stages import serialize_fb_object

__all__ = [
    "PACK_SECONDS",
    "BundleItem",
    "BundleRequest",
    "merge_fb",
    "pack_request",
    "plan_bundle_requests",
    "price_bundle",
    "run_bundle_requests",
]


@dataclass(frozen=True, slots=True)
class BundleItem[T]:
    """One trade and the resolved market it is priced on.

    Items that share a market should share the same :class:`ResolvedMarketData`
    object: markets are told apart by identity, so the product builder runs
    once per distinct object.
    """

    trade: T
    market: ResolvedMarketData


@dataclass(slots=True)
class BundleRequest:
    """One engine call of a bundle: the RPC, the request object, the trades' positions.

    ``positions[i]`` is the input position of the ``i``-th trade in the
    request's trade list (and so of the ``i``-th result the engine returns).
    """

    rpc: EngineRpc
    request: Any
    positions: list[int]
    markets: int = 1


# Timing only: when set, :func:`pack_request` adds the seconds it spends
# packing to the list's first element (a valuation run's packing time).
PACK_SECONDS: ContextVar[list[float] | None] = ContextVar("quantra_pack_seconds", default=None)


def pack_request(request: Any) -> bytes:  # noqa: ANN401 - any object-API request root
    """Pack an object-API request root into finished FlatBuffers bytes.

    The same packing every product's ``build_<product>_request`` does:
    ``ForceDefaults`` so zero-valued enums / scalars (``Frequency.Annual == 0``)
    are on the wire, since the engine requires every convention explicit.
    """

    started = time.perf_counter()
    builder = flatbuffers.Builder(2048)
    builder.ForceDefaults(True)
    builder.Finish(request.Pack(builder))
    out = bytes(builder.Output())
    log = PACK_SECONDS.get()
    if log is not None:
        log[0] += time.perf_counter() - started
    return out


class MergeConflictError(Exception):
    """Two FlatBuffers objects cannot be merged without changing one of them."""


# The FlatBuffers object-API classes carry their fields as plain instance
# attributes; these lists are registries keyed by ``id``.
_ID_ATTR: Final[str] = "id"


_GENERATED_PACKAGE: Final[str] = "quantra_common.engine_client._generated"


def _is_fb_object(value: object) -> bool:
    return type(value).__module__.startswith(_GENERATED_PACKAGE)


def _same(a: object, b: object) -> bool:
    if a is b:
        return True
    if _is_fb_object(a) or _is_fb_object(b) or isinstance(a, list) or isinstance(b, list):
        return serialize_fb_object(a) == serialize_fb_object(b)
    return a == b


def _element_id(value: object) -> object:
    return getattr(value, _ID_ATTR, None) if _is_fb_object(value) else None


def _merge_list(a: list[Any], b: list[Any], path: str) -> list[Any]:
    ids_a = [_element_id(x) for x in a]
    ids_b = [_element_id(x) for x in b]
    if not all(ids_a) or not all(ids_b):
        # Not an id registry (e.g. dates, holidays): must be the same list.
        if not _same(a, b):
            raise MergeConflictError(path)
        return a
    by_id = dict(zip(ids_a, a, strict=True))
    out = list(a)
    for element_id, element in zip(ids_b, b, strict=True):
        existing = by_id.get(element_id)
        if existing is None:
            by_id[element_id] = element
            out.append(element)
        elif existing is not element and not _same(existing, element):
            raise MergeConflictError(f"{path}[{element_id!r}]")
    return out


def merge_fb(a: Any, b: Any, path: str = "") -> Any:  # noqa: ANN401 - FlatBuffers object API
    """Merge two FlatBuffers object-API values; raise :class:`MergeConflictError`.

    * lists of objects with an ``id`` (curves, indices, surfaces, models,
      credit curves, quotes...) are unioned by id; one id with two different
      definitions is a conflict;
    * nested objects are merged field by field;
    * scalars must be equal. A field set on one side and absent on the other
      is a conflict (it would change the side that left it absent), except an
      absent list, which is the empty registry.

    ``a`` is never mutated; the result shares unchanged sub-objects with the
    inputs. ``merge_fb(x, x)`` returns ``x`` itself.
    """

    if a is b:
        return a
    if isinstance(a, list) or isinstance(b, list):
        # An absent list and an empty one are both the empty registry.
        if not b:
            return a if a is not None else b
        if not a:
            return b
        if not isinstance(a, list) or not isinstance(b, list):
            raise MergeConflictError(path)
        return _merge_list(a, b, path)
    if a is None or b is None:
        raise MergeConflictError(path)
    if _is_fb_object(a) and type(a) is type(b):
        merged = None
        for key in dict.fromkeys([*vars(a), *vars(b)]):
            value_a = getattr(a, key, None)
            value_b = getattr(b, key, None)
            value = merge_fb(value_a, value_b, f"{path}.{key}")
            if value is not value_a:
                if merged is None:
                    merged = copy.copy(a)
                setattr(merged, key, value)
        return a if merged is None else merged
    if not _same(a, b):
        raise MergeConflictError(path)
    return a


@dataclass(slots=True)
class _Market:
    rpc: EngineRpc
    request: Any
    positions: list[int]
    trade_objects: list[Any]


@dataclass(slots=True)
class _Bundle:
    rpc: EngineRpc
    template: Any
    pricing: Any
    markets: list[_Market] = field(default_factory=list)


BuildRequest = Callable[[Sequence[Any], ResolvedMarketData], tuple[EngineRpc, Any]]
"""Product hook: ``(trades, market) -> (rpc, object-API request)`` for one market."""


def _scalars_of(request: Any, trades_attr: str) -> dict[str, Any]:  # noqa: ANN401
    return {k: v for k, v in vars(request).items() if k not in ("pricing", trades_attr)}


def _join(bundle: _Bundle, market: _Market, trades_attr: str) -> bool:
    if bundle.rpc is not market.rpc:
        return False
    if not _same(
        _scalars_of(bundle.template, trades_attr), _scalars_of(market.request, trades_attr)
    ):
        return False
    try:
        bundle.pricing = merge_fb(bundle.pricing, market.request.pricing, "pricing")
    except MergeConflictError:
        return False
    bundle.markets.append(market)
    return True


def plan_bundle_requests[T](
    items: Sequence[BundleItem[T]],
    *,
    build: BuildRequest,
    trades_attr: str,
    max_trades: int | None = None,
) -> list[BundleRequest]:
    """Plan the engine requests that price ``items``.

    1. Items are grouped by market (object identity, first-seen order); the
       product ``build`` runs once per market on that market's trades.
    2. Markets are packed greedily into bundles: same RPC, same request flags,
       and ``Pricing`` blocks that merge without conflict (:func:`merge_fb`).
    3. A bundle's trades (market by market, input order within a market) are
       cut into requests of at most ``max_trades`` trades (``None``: one
       request per bundle); each request carries the merged ``Pricing`` of
       only the markets its trades use.
    """

    if max_trades is not None and max_trades < 1:
        msg = f"max_trades must be >= 1, got {max_trades}"
        raise ValueError(msg)
    groups: dict[int, tuple[ResolvedMarketData, list[int]]] = {}
    for position, item in enumerate(items):
        groups.setdefault(id(item.market), (item.market, []))[1].append(position)

    markets: list[_Market] = []
    for resolved, positions in groups.values():
        rpc, request = build([items[p].trade for p in positions], resolved)
        trade_objects = list(getattr(request, trades_attr) or [])
        if len(trade_objects) != len(positions):
            msg = f"builder returned {len(trade_objects)} trades for {len(positions)}"
            raise RuntimeError(msg)
        markets.append(_Market(rpc, request, positions, trade_objects))

    bundles: list[_Bundle] = []
    for one in markets:
        if not any(_join(bundle, one, trades_attr) for bundle in bundles):
            bundles.append(
                _Bundle(
                    rpc=one.rpc,
                    template=one.request,
                    pricing=one.request.pricing,
                    markets=[one],
                )
            )

    planned: list[BundleRequest] = []
    for bundle in bundles:
        rows = [
            (market_no, position, trade_object)
            for market_no, market in enumerate(bundle.markets)
            for position, trade_object in zip(market.positions, market.trade_objects, strict=True)
        ]
        size = max_trades or len(rows)
        for start in range(0, len(rows), size):
            chunk = rows[start : start + size]
            used = sorted({market_no for market_no, _p, _t in chunk})
            if len(bundle.markets) == 1 and len(chunk) == len(rows):
                # One market, one request: exactly what the single-market path sends.
                request = bundle.template
            else:
                pricing = bundle.markets[used[0]].request.pricing
                for market_no in used[1:]:
                    pricing = merge_fb(
                        pricing, bundle.markets[market_no].request.pricing, "pricing"
                    )
                request = copy.copy(bundle.template)
                request.pricing = pricing
                setattr(request, trades_attr, [t for _m, _p, t in chunk])
            planned.append(
                BundleRequest(
                    rpc=bundle.rpc,
                    request=request,
                    positions=[p for _m, p, _t in chunk],
                    markets=len(used),
                )
            )
    return planned


DecodeResponse = Callable[[bytes, int, EngineRpc], Sequence[Any]]
"""Product hook: ``(response bytes, expected count, rpc) -> results``."""


async def run_bundle_requests[R](
    engine: EngineClient,
    planned: Sequence[BundleRequest],
    *,
    count: int,
    pack: Callable[[Any], bytes],
    decode: Callable[[bytes, int, EngineRpc], Sequence[R]],
    max_concurrency: int = DEFAULT_MAX_CONCURRENCY,
) -> list[R]:
    """Send the planned requests (at most ``max_concurrency`` in flight); results in input order."""

    async def send(eng: EngineClient, batch: EngineBatch[BundleRequest]) -> Sequence[Sequence[R]]:
        (plan,) = batch.trades
        response = await eng.call(plan.rpc, pack(plan.request))
        return [decode(response, len(plan.positions), plan.rpc)]

    per_request = await execute(
        OneTradePerCall(),
        engine,
        list(planned),
        price_batch=send,
        max_concurrency=max_concurrency,
    )
    results: list[R | None] = [None] * count
    for plan, chunk in zip(planned, per_request, strict=True):
        for position, result in zip(plan.positions, chunk, strict=True):
            results[position] = result
    missing = [i for i, r in enumerate(results) if r is None]
    if missing:
        msg = f"no result for trade positions {missing[:10]}"
        raise RuntimeError(msg)
    return [r for r in results if r is not None]


async def price_bundle[T, R](
    engine: EngineClient,
    items: Sequence[BundleItem[T]],
    *,
    build: BuildRequest,
    trades_attr: str,
    pack: Callable[[Any], bytes],
    decode: Callable[[bytes, int, EngineRpc], Sequence[R]],
    max_trades: int | None = None,
    max_concurrency: int = DEFAULT_MAX_CONCURRENCY,
) -> list[R]:
    """:func:`plan_bundle_requests` + :func:`run_bundle_requests` in one call."""

    if not items:
        return []
    planned = plan_bundle_requests(
        items, build=build, trades_attr=trades_attr, max_trades=max_trades
    )
    return await run_bundle_requests(
        engine, planned, count=len(items), pack=pack, decode=decode, max_concurrency=max_concurrency
    )
