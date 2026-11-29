"""Experiment: the runner's own packing in a fork process pool (no engine module).

``RUN_ENGINE_CLIENT=own_pool``. The runner plans its requests as on the own
path (:mod:`.chunking`), builds each request object with the product's
builder in this process, packs them in a pool of forked processes (the
objects are read from this module's copy taken at fork time, so only an
index crosses the process boundary) and sends the bytes through its own
engine client, decoding with the product's decoder. Measures whether the
gain of the engine's batch client comes from packing in parallel alone.
"""

from __future__ import annotations

import multiprocessing
import os
import time
from concurrent.futures import ProcessPoolExecutor
from typing import Any, Final

import flatbuffers

SWITCH_VALUE: Final[str] = "own_pool"
_POOL_MIN_TRADES: Final[int] = 500

# The request objects of the batch being packed (read by the forked workers).
_REQUESTS: list[Any] = []


def enabled() -> bool:
    return os.environ.get("RUN_ENGINE_CLIENT", "").strip().lower() == SWITCH_VALUE


def pack_index(i: int) -> tuple[bytes, float]:
    started = time.perf_counter()
    builder = flatbuffers.Builder(2048)
    builder.ForceDefaults(True)
    builder.Finish(_REQUESTS[i].Pack(builder))
    return bytes(builder.Output()), time.perf_counter() - started


def pool_for(requests: list[Any], trades: int) -> ProcessPoolExecutor | None:
    """A fork pool reading ``requests`` (None when too small to pay for the processes)."""

    global _REQUESTS  # noqa: PLW0603 -- read by the forked workers
    if trades < _POOL_MIN_TRADES or len(requests) < 2:  # noqa: PLR2004
        return None
    _REQUESTS = requests
    workers = min(len(requests), os.cpu_count() or 1)
    pool = ProcessPoolExecutor(workers, mp_context=multiprocessing.get_context("fork"))
    # Fork every worker now, while _REQUESTS holds this batch.
    list(pool.map(_noop, range(workers)))
    return pool


def _noop(_i: int) -> None:
    return None


def pack_here(request: Any) -> tuple[bytes, float]:  # noqa: ANN401
    started = time.perf_counter()
    builder = flatbuffers.Builder(2048)
    builder.ForceDefaults(True)
    builder.Finish(request.Pack(builder))
    return bytes(builder.Output()), time.perf_counter() - started


__all__ = ["SWITCH_VALUE", "enabled", "pack_here", "pack_index", "pool_for"]
