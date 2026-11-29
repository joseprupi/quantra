"""Engine requests assembled from per-trade blocks (``RUN_TRADE_BLOCKS``).

A thin layer over the engine client's request blocks
(``quantra_client.blocks``, engine 0.17.5, vendored at the tag by
``tools/regen_engine_bindings.sh``). This module is the only one in the
platform that imports it; the platform does no FlatBuffers layout work of its
own (no builder internals, no offsets): packing, assembly, the market's value
slots, patching and the structural check are the engine's helpers.

* A *trade block* is one trade table packed alone
  (:func:`pack_trade` = ``pack_trade_block``, ``ForceDefaults`` as every
  request builder): ``data`` (length a multiple of 8) and ``table_offset``
  (the table's position counted back from the end of ``data``), the two
  columns ``app.trade_blocks.block`` / ``table_off`` store.
* A *template* (:func:`template`) is what a market's requests share: the
  client method, the market (``Pricing``) packed alone as a block with the
  slot of every numeric value (``pack_market_block``) and the request root's
  other fields (``include_flows``, ...).
* :func:`assemble` = ``assemble_request`` with the template's market block;
  ``price_only`` sets the request field of that name (engine >= 0.17.5).
* :func:`patch_market` overwrites market values by engine path
  (``rates.curves[<id>].points[3].point.rate``) with ``patch_values``.
* :func:`price_only_npvs` reads a price-only response (``GroupResult.npvs``).
* :data:`SCHEMA_HASH`: the schema the vendored client packs for; a stored
  block is valid only under the same hash (:mod:`.trade_blocks`).
"""

from __future__ import annotations

import os
import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Final, Protocol

from quantra_common.engine_client import EngineRpc
from quantra_orchestrator._vendor.quantra_client import batch as _batch
from quantra_orchestrator._vendor.quantra_client import blocks as _blocks
from quantra_orchestrator._vendor.quantra_client.client import Client as _Client

SCHEMA_HASH: Final[str] = str(_blocks.SCHEMA_HASH)

if TYPE_CHECKING:  # the vendored client is untyped: its two value types, as typed here

    class Block(Protocol):
        """``quantra_client.blocks.Block``."""

        data: bytes
        table_offset: int
        type_name: str | None

        @property
        def table_position(self) -> int: ...

    class Slot(Protocol):
        """``quantra_client.blocks.Slot``."""

        offset: int
        kind: str

else:
    Block = _blocks.Block
    Slot = _blocks.Slot

# EngineRpc value ("PriceVanillaSwap") -> the client's method name ("vanilla_swap").
_METHODS: Final[dict[str, str]] = {
    path.rsplit("/", 1)[1]: name for name, path in _Client.METHODS.items()
}
VERIFY_ENV: Final[str] = "RUN_VERIFY_REQUESTS"


def method_for(rpc: EngineRpc | str) -> str:
    """The client method name of an engine RPC (``PriceVanillaSwap`` -> ``vanilla_swap``)."""

    return _METHODS[str(rpc)]


def pack_trade(obj: Any) -> Block:  # noqa: ANN401 -- an object-API trade table
    """One trade (the element object of a request's trade list) packed alone."""

    block: Block = _blocks.pack_trade_block(obj)
    return block


def block_of(data: bytes, table_offset: int) -> Block:
    """A stored block (``app.trade_blocks.block`` / ``table_off``)."""

    block: Block = _blocks.Block(bytes(data), int(table_offset))
    return block


@dataclass(frozen=True, slots=True)
class Template:
    """What a market's requests share (built once per market)."""

    method: str
    market: Block | None
    slots: Mapping[str, Slot]
    fields: Mapping[str, Any] = field(default_factory=dict)


def template(rpc: EngineRpc | str, root: Any, trades_attr: str) -> Template:  # noqa: ANN401
    """The template of ``root`` (a request root built with no trades).

    ``root.pricing`` is packed alone (``pack_market_block``); the root's other
    fields (object attribute names) are kept as request fields.
    """

    pricing = getattr(root, "pricing", None)
    market: Block | None = None
    slots: Mapping[str, Slot] = {}
    if pricing is not None:
        market, slots = _blocks.pack_market_block(pricing)
    # Object attributes only: a root converted from engine JSON (fb_json) also
    # carries an instance ``Pack`` (its presence-keeping wrapper).
    fields = {
        k: v
        for k, v in vars(root).items()
        if k not in (trades_attr, "pricing", "priceOnly") and k[:1].islower() and not callable(v)
    }
    return Template(method_for(rpc), market, slots, fields)


def assemble(
    tpl: Template,
    blocks: Sequence[Block],
    *,
    market: Block | None = None,
    price_only: bool = False,
) -> bytes:
    """A finished request of ``blocks`` on the template's market (or ``market``)."""

    fields = dict(tpl.fields)
    if price_only:
        fields["price_only"] = True
    block = market if market is not None else tpl.market
    data: bytes = _blocks.assemble_request(tpl.method, blocks, pricing_block=block, **fields).data
    if verify_enabled():
        _blocks.verify_request(tpl.method, data)
    return data


def block_group(
    tpl: Template,
    blocks: Sequence[Block],
    *,
    market: Block | None = None,
    price_only: bool = False,
) -> Any:  # noqa: ANN401 -- the client's BlockGroup
    """The same request(s) as :func:`assemble`, as a ``price_batch`` group."""

    fields = dict(tpl.fields)
    if price_only:
        fields["price_only"] = True
    block = market if market is not None else tpl.market
    return _blocks.BlockGroup(blocks, pricing_block=block, **fields)


def patch_market(tpl: Template, values: Mapping[str, float], market: Block | None = None) -> Block:
    """A copy of the market block with ``values`` (``{engine path: number}``) written."""

    base = market if market is not None else tpl.market
    if base is None:
        msg = "the template has no market block"
        raise ValueError(msg)
    data = _blocks.patch_values(base.data, base.table_position, tpl.slots, dict(values))
    out: Block = _blocks.Block(bytes(data), base.table_offset, base.type_name)
    return out


# --------------------------------------------------------------------------- engine paths

_CURVE_LISTS: Final[tuple[tuple[str, str, str], ...]] = (
    # (path prefix, attribute of Pricing, attribute of that table)
    ("rates.curves", "rates", "curves"),
    ("inflation.inflation_curves", "inflation", "inflationCurves"),
)
_CAMEL = re.compile(r"(?<!^)(?=[A-Z])")


def _snake(attr: str) -> str:
    return _CAMEL.sub("_", attr).lower()


def find_values(
    tpl: Template,
    pricing: Any,  # noqa: ANN401 -- the probe market's PricingT
    wanted: Mapping[str, float],
) -> dict[str, str] | None:
    """The engine path of every value of ``wanted`` (``{key: sentinel}``) in ``pricing``.

    ``pricing`` is the template's market built again with each wanted value
    set to its sentinel (a number no other field holds). Its curve points are
    searched for the sentinels; each hit gives the path
    ``<list>[<curve id or index>].points[<k>].point.<field>`` (whichever form
    the template's slots hold). The result is then proven: the probe market
    packed must equal the template's market with the sentinels patched in at
    those paths, byte for byte. ``None`` when a key is not found, found twice,
    or the proof fails (a value written transformed, the layout moved): the
    caller builds those markets again instead of patching.
    """

    if tpl.market is None or len(set(wanted.values())) != len(wanted):
        return None
    by_value = {v: k for k, v in wanted.items()}
    out: dict[str, str] = {}
    for prefix, outer, inner in _CURVE_LISTS:
        holder = getattr(pricing, outer, None)
        curves = getattr(holder, inner, None) or []
        for ci, curve in enumerate(curves):
            for k, wrapper in enumerate(getattr(curve, "points", None) or []):
                point = getattr(wrapper, "point", None)
                if point is None:
                    continue
                for attr, value in vars(point).items():
                    if not isinstance(value, float) or value not in by_value:
                        continue
                    key = by_value[value]
                    if key in out:
                        return None
                    tail = f".points[{k}].point.{_snake(attr)}"
                    path = next(
                        (
                            p
                            for p in (f"{prefix}[{curve.id}]{tail}", f"{prefix}[{ci}]{tail}")
                            if p in tpl.slots
                        ),
                        None,
                    )
                    if path is None:
                        return None
                    out[key] = path
    if set(out) != set(wanted):
        return None
    probe, _slots = _blocks.pack_market_block(pricing)
    patched = patch_market(tpl, {out[k]: v for k, v in wanted.items()})
    if probe.data != patched.data or probe.table_offset != patched.table_offset:
        return None
    return out


# --------------------------------------------------------------------------- responses


def price_only_npvs(rpc: EngineRpc | str, data: bytes, count: int) -> list[float]:
    """The NPVs of a ``price_only`` response (request order), via ``GroupResult.npvs``."""

    method = method_for(rpc)
    _attr, response_class, _accessor = _batch.TRADE_LISTS[method]
    response = response_class.GetRootAs(data, 0)
    if response.NpvsLength() != count:
        msg = f"price-only response holds {response.NpvsLength()} NPVs for {count} trades"
        raise ValueError(msg)
    group = _batch.GroupResult(method, count)
    group.responses.append((0, count, response))
    return [float(x) for x in group.npvs()]


SEND_ENV: Final[str] = "RUN_BLOCKS_SEND"


def send_mode() -> str:
    """``RUN_BLOCKS_SEND`` (runner): ``own`` (default) sends each assembled request on
    the runner's own channel; ``batch`` hands the requests as ``BlockGroup`` s to the
    engine client's ``price_batch`` (measured in docs/portfolio.md)."""

    raw = os.environ.get(SEND_ENV, "own").strip().lower()
    return "batch" if raw in ("batch", "price_batch") else "own"


def verify_enabled() -> bool:
    """``RUN_VERIFY_REQUESTS`` (default off): check every assembled request with the
    engine client's verifier before sending it (a debugging aid; slow)."""

    return os.environ.get(VERIFY_ENV, "").strip().lower() in ("1", "true", "on", "yes")


def verify(rpc: EngineRpc | str, data: bytes) -> None:
    """The engine client's structural check of a request (raises ``ValueError``)."""

    _blocks.verify_request(method_for(rpc), data)


__all__ = [
    "SCHEMA_HASH",
    "SEND_ENV",
    "VERIFY_ENV",
    "Block",
    "Slot",
    "Template",
    "assemble",
    "block_group",
    "block_of",
    "find_values",
    "method_for",
    "pack_trade",
    "patch_market",
    "price_only_npvs",
    "send_mode",
    "verify",
    "verify_enabled",
]
