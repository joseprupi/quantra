"""A task's market groups through the engine's batch client (``price_batch``).

The engine ships a batch pricing module in its Python client
(``quantra_client.batch``, engine 0.17.3): one request per market, a large
market split across the engine's workers, at most ``max_trades`` trades per
request, the requests packed in processes, RESOURCE_EXHAUSTED / UNAVAILABLE
resent with back-off. It is vendored at the engine tag into
``quantra_orchestrator._vendor.quantra_client`` by
``tools/regen_engine_bindings.sh`` (nothing reads an engine checkout at run
time). With the client, the runner builds each market group's object-API
request with the product's own builder (the objects the own path packs),
hands the groups to ``price_batch`` with one reused ``BatchPool`` per runner
process and decodes each priced chunk with the product's own decoder as it
arrives (``on_result``).

``RUN_ENGINE_CLIENT`` (read per task):

* unset / ``auto`` (default): the client for a task of a product in
  :data:`AUTO_KINDS` holding at least ``RUN_BATCH_POOL_MIN_TRADES`` trades
  (default 1000) when this runner has a packing pool; the own path otherwise
  (small tasks, swaptions, a runner with 2 usable CPUs or fewer). Measured in
  docs/portfolio.md, "Engine batch client".
* ``own``: the runner's own pack and send loop for every task (the 0.11.1
  path, byte for byte).
* ``batch`` (or ``price_batch``): the client for every batch of every product
  with a codec; tasks below the threshold (or without a pool) pack in a
  thread.

The pool (``RUN_BATCH_POOL``, default on when the runner may use more than 2
CPUs): created on first use, closed when the runner stops; its size is
``RUN_BATCH_PROCESSES`` or the CPUs this container may use (cgroup quota and
affinity, not the host's count) capped at :data:`POOL_CAP`. Each process
holds a copy of the runner (~134 MB).

What stays here (the module does not cover it):

* a market group whose request cannot be built (a translation error, the
  swap fixing pre-flight): the own path splits it and maps the errors;
* every chunk the module reports failed (except a cancel and an engine
  deadline): its trades are priced again by the own path, which halves down
  to single trades and maps the refusal codes exactly as before; the
  module's errors carry no trailing metadata, so the platform's error
  mapping cannot run on them;
* the decision to use the process pool for a batch: the module always uses a
  ``BatchPool`` it is given, whatever the batch size.
"""

from __future__ import annotations

import math
import os
import threading
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Final

from quantra_common.engine_client import EngineRpc
from quantra_orchestrator.commodities import engine_map, swap_pricing
from quantra_orchestrator.pricing.bonds.engine_io import (
    build_fixed_bond_request_object,
    build_floating_bond_request_object,
    decode_fixed_bond_response,
    decode_floating_bond_response,
)
from quantra_orchestrator.pricing.cds.engine_io import build_cds_request_object, decode_cds_response
from quantra_orchestrator.pricing.equity_options.engine_io import (
    EQUITY_OPTION_ENGINE_RPC,
    build_equity_option_request_object,
    decode_equity_option_response,
)
from quantra_orchestrator.pricing.fx_forward.engine_io import (
    FX_FORWARD_ENGINE_RPC,
    build_fx_forward_request_object,
    decode_fx_forward_response,
    reporting_currency_of,
)
from quantra_orchestrator.pricing.swap_ir.engine_io import (
    SWAP_IR_OIS_ENGINE_RPC,
    build_swap_ir_request_object,
    decode_swap_ir_response,
    swap_ir_engine_rpc,
)
from quantra_orchestrator.pricing.swaps_inflation.engine_io import (
    SWAP_INFLATION_YEAR_ON_YEAR_RPC,
    build_swap_inflation_request_object,
    decode_swap_inflation_response,
    swap_inflation_engine_rpc,
)
from quantra_orchestrator.pricing.swaption.engine_io import (
    build_swaption_request_object,
    decode_swaption_response,
)

MODE_ENV: Final[str] = "RUN_ENGINE_CLIENT"
MODE_AUTO: Final[str] = "auto"
MODE_OWN: Final[str] = "own"
MODE_BATCH: Final[str] = "batch"
PROCESSES_ENV: Final[str] = "RUN_BATCH_PROCESSES"
SERIAL_ENV: Final[str] = "RUN_BATCH_SERIAL"
POOL_ENV: Final[str] = "RUN_BATCH_POOL"
POOL_MIN_ENV: Final[str] = "RUN_BATCH_POOL_MIN_TRADES"
START_ENV: Final[str] = "RUN_BATCH_START_METHOD"

# A task below this many trades stays on the own path (``auto``) or packs in a
# thread (``batch``).
DEFAULT_POOL_MIN_TRADES: Final[int] = 1000
# Packing processes at most (16 measured best on a 24-core box).
POOL_CAP: Final[int] = 16
# At most this many usable CPUs: no pool (the own path).
MIN_POOL_CPUS: Final[int] = 3
# Products ``auto`` sends through the client (swaptions measured slower there).
AUTO_KINDS: Final[frozenset[str]] = frozenset(
    {
        "swaps_ir",
        "bonds_fixed",
        "bonds_floating",
        "cds",
        "equity_options",
        "swaps_inflation",
        "fx_forwards",
        "commodity_swaps",
    }
)

_OWN_VALUES: Final[frozenset[str]] = frozenset({"own", "off", "none", "0", "false", "no"})
_BATCH_VALUES: Final[frozenset[str]] = frozenset({"batch", "price_batch", "client", "on"})
_TRUE: Final[frozenset[str]] = frozenset({"1", "true", "yes", "on"})
_FALSE: Final[frozenset[str]] = frozenset({"0", "false", "no", "off"})

# Our engine RPC -> the module's method key (``Client.METHODS``).
METHOD_KEYS: Final[dict[EngineRpc, str]] = {
    EngineRpc.PRICE_VANILLA_SWAP: "vanilla_swap",
    EngineRpc.PRICE_OIS_SWAP: "ois_swap",
    EngineRpc.PRICE_FIXED_RATE_BOND: "fixed_rate_bond",
    EngineRpc.PRICE_FLOATING_RATE_BOND: "floating_rate_bond",
    EngineRpc.PRICE_CDS: "cds",
    EngineRpc.PRICE_SWAPTION: "swaption",
    EngineRpc.PRICE_FX_FORWARD: "fx_forward",
    EngineRpc.PRICE_COMMODITY_SWAP: "commodity_swap",
    EngineRpc.PRICE_EQUITY_OPTION: "equity_option",
    EngineRpc.PRICE_ZERO_COUPON_INFLATION_SWAP: "zero_coupon_inflation_swap",
    EngineRpc.PRICE_YEAR_ON_YEAR_INFLATION_SWAP: "year_on_year_inflation_swap",
}


def mode() -> str:
    """``RUN_ENGINE_CLIENT``: ``auto`` (unset), ``own`` or ``batch``; ``own_pool`` = the
    experiment of :mod:`.pool_pack`; anything else = ``own``."""

    raw = os.environ.get(MODE_ENV, "").strip().lower()
    if raw in ("", MODE_AUTO):
        return MODE_AUTO
    if raw in _BATCH_VALUES:
        return MODE_BATCH
    if raw == "own_pool":
        return raw
    return MODE_OWN


def processes_setting() -> int | None:
    """``RUN_BATCH_PROCESSES``: unset = :func:`default_processes`, ``0`` = no pool."""

    raw = os.environ.get(PROCESSES_ENV, "").strip()
    if not raw:
        return None
    try:
        return max(0, int(raw))
    except ValueError:
        return None


def serial_setting() -> bool:
    """``RUN_BATCH_SERIAL``: one batch-client call at a time per runner (default on)."""

    return os.environ.get(SERIAL_ENV, "1").strip() not in ("0", "false", "no")


def _cgroup_cpus() -> int | None:
    """The CPU quota of this container in whole CPUs (cgroup v2, else v1); None = no quota."""

    try:
        quota, period = Path("/sys/fs/cgroup/cpu.max").read_text().split()[:2]
        if quota != "max":
            return max(1, math.floor(int(quota) / int(period)))
        return None
    except (OSError, ValueError):
        pass
    try:
        quota_us = int(Path("/sys/fs/cgroup/cpu/cpu.cfs_quota_us").read_text())
        period_us = int(Path("/sys/fs/cgroup/cpu/cpu.cfs_period_us").read_text())
    except (OSError, ValueError):
        return None
    if quota_us <= 0 or period_us <= 0:
        return None
    return max(1, math.floor(quota_us / period_us))


def usable_cpus() -> int:
    """The CPUs this process may use: its affinity, capped by the cgroup quota."""

    try:
        cpus = len(os.sched_getaffinity(0))
    except (AttributeError, OSError):  # pragma: no cover - not Linux
        cpus = os.cpu_count() or 1
    quota = _cgroup_cpus()
    return max(1, min(cpus, quota) if quota is not None else cpus)


def default_processes() -> int:
    """Packing processes by default: 0 on 2 CPUs or fewer, else the CPUs capped at 16."""

    cpus = usable_cpus()
    return 0 if cpus < MIN_POOL_CPUS else min(cpus, POOL_CAP)


def pool_processes() -> int:
    """The pool's size: ``RUN_BATCH_PROCESSES`` when set, else :func:`default_processes`."""

    explicit = processes_setting()
    return default_processes() if explicit is None else explicit


def pool_setting() -> bool:
    """``RUN_BATCH_POOL``: one reusable ``BatchPool`` per runner process.

    Unset = on when the pool would have processes (more than 2 usable CPUs).
    """

    raw = os.environ.get(POOL_ENV, "").strip().lower()
    if raw in _FALSE:
        return False
    if raw in _TRUE:
        return pool_processes() > 0
    return pool_processes() > 0


def pool_min_trades() -> int:
    """``RUN_BATCH_POOL_MIN_TRADES``: a smaller task stays on the own path (``auto``)."""

    raw = os.environ.get(POOL_MIN_ENV, "").strip()
    try:
        return max(0, int(raw)) if raw else DEFAULT_POOL_MIN_TRADES
    except ValueError:
        return DEFAULT_POOL_MIN_TRADES


def start_method_setting() -> str | None:
    """``RUN_BATCH_START_METHOD``: forkserver | spawn | fork; unset = the module's default."""

    raw = os.environ.get(START_ENV, "").strip().lower()
    return raw or None


def use_client(kind: str, trades: int) -> bool:
    """Whether a task of ``kind`` with ``trades`` ready trades goes through the client."""

    if kind not in CODECS:
        return False
    current = mode()
    if current == MODE_BATCH:
        return True
    if current != MODE_AUTO or kind not in AUTO_KINDS:
        return False
    return trades >= pool_min_trades() and pool_setting()


# --------------------------------------------------------------------------- the module


_POOL_LOCK = threading.Lock()
_POOL: Any = None


def load_module() -> Any:  # noqa: ANN401 -- the vendored quantra_client.batch
    """The engine's batch module, vendored at the engine tag (imported on first use)."""

    from quantra_orchestrator._vendor.quantra_client import batch  # noqa: PLC0415

    return batch


def batch_pool(module: Any) -> Any:  # noqa: ANN401 -- the module and its BatchPool
    """This process's ``BatchPool`` (started on first use), or None when there is no pool."""

    global _POOL  # noqa: PLW0603 -- one pool per process
    if not pool_setting():
        return None
    with _POOL_LOCK:
        if _POOL is None or _POOL.closed:
            _POOL = module.BatchPool(
                processes=pool_processes(), start_method=start_method_setting()
            )
        return _POOL


def packing(module: Any, trades: int) -> tuple[Any, int | None]:  # noqa: ANN401
    """``(pool, processes)`` for a batch of ``trades``: the process's ``BatchPool``, or
    None and 0 (no pool, or below ``RUN_BATCH_POOL_MIN_TRADES``: pack in a thread; the
    module would use a given pool for any size), or None and ``RUN_BATCH_PROCESSES``
    with the pool switched off (the module's own pool per batch)."""

    pool = batch_pool(module)
    if pool is None:
        explicit = processes_setting() if os.environ.get(POOL_ENV, "").strip() else None
        return None, explicit or 0
    if trades < pool_min_trades():
        return None, 0
    return pool, None


def close_pool() -> None:
    """Shut this process's ``BatchPool`` down (bounded in time by the module)."""

    global _POOL
    with _POOL_LOCK:
        pool, _POOL = _POOL, None
    if pool is not None:
        pool.close()


# --------------------------------------------------------------------------- per product


Build = Callable[[Sequence[Any], Any, dict[str, Any]], tuple[EngineRpc, Any]]
Decode = Callable[[bytes, Sequence[Any], EngineRpc, Any, dict[str, Any]], list[Any]]


@dataclass(frozen=True, slots=True)
class Codec:
    """How one product kind's market group becomes a request and a response becomes results."""

    build: Build
    decode: Decode


def _swap_build(
    trades: Sequence[Any],
    market: Any,  # noqa: ANN401 -- a resolved market
    shared: dict[str, Any],
) -> tuple[EngineRpc, Any]:
    del shared
    return swap_ir_engine_rpc(market), build_swap_ir_request_object(trades, resolved=market)


def _swap_decode(
    data: bytes,
    trades: Sequence[Any],
    rpc: EngineRpc,
    market: Any,  # noqa: ANN401 -- a resolved market
    shared: dict[str, Any],
) -> list[Any]:
    del market, shared
    return list(
        decode_swap_ir_response(
            data, expected_count=len(trades), overnight=rpc is SWAP_IR_OIS_ENGINE_RPC
        )
    )


def _inflation_build(
    trades: Sequence[Any],
    market: Any,  # noqa: ANN401 -- a resolved market
    shared: Mapping[str, Any],
) -> tuple[EngineRpc, Any]:
    return (
        swap_inflation_engine_rpc(shared),
        build_swap_inflation_request_object(trades, shared, resolved=market),
    )


def _inflation_decode(
    data: bytes,
    trades: Sequence[Any],
    rpc: EngineRpc,
    market: Any,  # noqa: ANN401 -- a resolved market
    shared: dict[str, Any],
) -> list[Any]:
    del market, shared
    kind = "year_on_year" if rpc is SWAP_INFLATION_YEAR_ON_YEAR_RPC else "zero_coupon"
    return list(decode_swap_inflation_response(data, expected_count=len(trades), swap_kind=kind))


def _commodity_build(
    trades: Sequence[Any],
    market: Any,  # noqa: ANN401 -- the commodity route's prepared market
    shared: dict[str, Any],
) -> tuple[EngineRpc, Any]:
    root = swap_pricing.swaps_root(
        market,
        trades,
        include_flows=bool(shared.get("include_flows")),
        include_observations=False,
    )
    return EngineRpc.PRICE_COMMODITY_SWAP, root


def _commodity_decode(
    data: bytes,
    trades: Sequence[Any],
    rpc: EngineRpc,
    market: Any,  # noqa: ANN401 -- the commodity route's prepared market
    shared: dict[str, Any],
) -> list[Any]:
    del rpc, shared
    decoded = engine_map.decode_swap_responses(data)
    if len(decoded) != len(trades):
        msg = f"the engine returned {len(decoded)} commodity swaps for {len(trades)}"
        raise RuntimeError(msg)
    return [swap_pricing.swap_result(d, market) for d in decoded]


CODECS: Final[dict[str, Codec]] = {
    "swaps_ir": Codec(_swap_build, _swap_decode),
    "bonds_fixed": Codec(
        lambda t, m, _s: (
            EngineRpc.PRICE_FIXED_RATE_BOND,
            build_fixed_bond_request_object(t, resolved=m),
        ),
        lambda d, t, _r, _m, _s: list(decode_fixed_bond_response(d, expected_count=len(t))),
    ),
    "bonds_floating": Codec(
        lambda t, m, _s: (
            EngineRpc.PRICE_FLOATING_RATE_BOND,
            build_floating_bond_request_object(t, resolved=m),
        ),
        lambda d, t, _r, _m, _s: list(decode_floating_bond_response(d, expected_count=len(t))),
    ),
    "cds": Codec(
        lambda t, m, s: (EngineRpc.PRICE_CDS, build_cds_request_object(t, s, resolved=m)),
        lambda d, t, _r, _m, _s: list(decode_cds_response(d, expected_count=len(t))),
    ),
    "swaptions": Codec(
        lambda t, m, _s: (EngineRpc.PRICE_SWAPTION, build_swaption_request_object(t, resolved=m)),
        lambda d, t, _r, _m, _s: list(decode_swaption_response(d, expected_count=len(t))),
    ),
    "equity_options": Codec(
        lambda t, m, _s: (
            EQUITY_OPTION_ENGINE_RPC,
            build_equity_option_request_object(t, resolved=m),
        ),
        lambda d, t, _r, _m, _s: list(decode_equity_option_response(d, expected_count=len(t))),
    ),
    "swaps_inflation": Codec(_inflation_build, _inflation_decode),
    "fx_forwards": Codec(
        lambda t, m, _s: (FX_FORWARD_ENGINE_RPC, build_fx_forward_request_object(t, resolved=m)),
        lambda d, t, _r, _m, _s: list(
            decode_fx_forward_response(
                d,
                expected_count=len(t),
                reporting_currencies=[reporting_currency_of(x) for x in t],
            )
        ),
    ),
    "commodity_swaps": Codec(_commodity_build, _commodity_decode),
}


# --------------------------------------------------------------------------- the channel


_CHANNELS: dict[str, Any] = {}
_CHANNEL_LOCK = threading.Lock()


def channel(target: str) -> Any:  # noqa: ANN401 -- a grpc.Channel
    """One synchronous gRPC channel per engine target in this process."""

    import grpc  # noqa: PLC0415 -- only with the switch on

    with _CHANNEL_LOCK:
        ch = _CHANNELS.get(target)
        if ch is None:
            ch = grpc.insecure_channel(
                target,
                options=[
                    ("grpc.max_receive_message_length", 64 * 1024 * 1024),
                    ("grpc.max_send_message_length", 64 * 1024 * 1024),
                ],
            )
            _CHANNELS[target] = ch
        return ch


# --------------------------------------------------------------------------- the module's errors


def _code_name(error: Any) -> str | None:  # noqa: ANN401 -- the module's QuantraError
    return getattr(getattr(error, "code", None), "name", None)


def _reason(error: Any) -> str | None:  # noqa: ANN401 -- the module's QuantraError
    details = getattr(error, "details", None)
    if isinstance(details, Mapping):
        reason = details.get("reason")
        return reason if isinstance(reason, str) else None
    return None


def is_cancelled(error: Any) -> bool:  # noqa: ANN401 -- the module's QuantraError
    """Trades left unsent because ``stop`` returned true (the run was cancelled or lost)."""

    return _code_name(error) == "CANCELLED" and _reason(error) == "Cancelled"


def is_batch_deadline(error: Any) -> bool:  # noqa: ANN401 -- the module's QuantraError
    """Trades left unsent because the batch ``deadline`` passed (never reached the engine)."""

    return _code_name(error) == "DEADLINE_EXCEEDED" and _reason(error) == "BatchDeadline"


def is_deadline(error: Any) -> bool:  # noqa: ANN401 -- the module's QuantraError
    """A chunk the engine did not finish before the call's deadline."""

    return _code_name(error) == "DEADLINE_EXCEEDED" and not is_batch_deadline(error)


def is_overload(error: Any) -> bool:  # noqa: ANN401 -- the module's QuantraError
    """A call refused because every engine worker was busy (not a message too large)."""

    return _code_name(error) == "RESOURCE_EXHAUSTED" and "larger than max" not in str(error)


__all__ = [
    "CODECS",
    "METHOD_KEYS",
    "Codec",
    "batch_pool",
    "channel",
    "close_pool",
    "default_processes",
    "is_batch_deadline",
    "is_cancelled",
    "is_deadline",
    "is_overload",
    "load_module",
    "mode",
    "packing",
    "pool_min_trades",
    "pool_processes",
    "pool_setting",
    "processes_setting",
    "serial_setting",
    "start_method_setting",
    "usable_cpus",
    "use_client",
]
