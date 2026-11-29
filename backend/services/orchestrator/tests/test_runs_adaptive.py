"""The runner's adaptive concurrency against a simulated engine (no engine, no database)."""

from __future__ import annotations

import asyncio
from itertools import pairwise

from quantra_orchestrator.runs.adaptive import AdaptiveLimiter, merge, size_bucket
from quantra_orchestrator.runs.capacity import engine_capacity, parse_capacity, usable_workers

BASE_S = 0.002


async def _drive(limiter: AdaptiveLimiter, capacity: int, requests: int) -> list[int]:
    """Send ``requests`` through the limiter; latency = base x max(1, in flight / capacity)."""

    seen: list[int] = []
    remaining = requests

    async def client() -> None:
        nonlocal remaining
        while remaining > 0:
            remaining -= 1
            async with limiter.slot():
                latency = BASE_S * max(1.0, limiter.in_flight / capacity)
                await asyncio.sleep(latency)
                limiter.record("swaps_ir:256", latency)
                seen.append(limiter.limit)

    await asyncio.gather(*(client() for _ in range(80)))
    return seen


async def test_settles_near_the_engine_capacity() -> None:
    limiter = AdaptiveLimiter(4, ceiling=64)
    seen = await _drive(limiter, capacity=8, requests=1500)
    tail = [x for x in seen[-300:] if x > limiter.probe_limit]  # outside the probes
    assert limiter.max_limit >= 8  # it climbed to the capacity
    assert min(tail) >= 3  # and oscillates around it (halving 6 gives 3),
    assert max(tail) <= 17  # not up to the ceiling
    assert limiter.adjustments[0]["reason"] == "probe"  # the low-load baseline first
    assert any(a["reason"] == "latency" for a in limiter.adjustments)


async def test_climbs_further_with_more_capacity() -> None:
    small = AdaptiveLimiter(8, ceiling=64)
    big = AdaptiveLimiter(8, ceiling=64)
    await _drive(small, capacity=8, requests=1500)
    await _drive(big, capacity=24, requests=1500)
    assert big.max_limit > small.max_limit
    assert big.max_limit >= 24


async def test_ceiling_errors_and_switch_off() -> None:
    capped = AdaptiveLimiter(4, ceiling=6)
    await _drive(capped, capacity=64, requests=600)
    assert capped.max_limit == 6

    hit = AdaptiveLimiter(16, ceiling=64, probe_limit=16)  # no probe
    hit.overloaded("engine_overloaded")
    hit.overloaded("engine_overloaded")  # once per window
    assert hit.limit == 8
    for code in ("engine_invalid_request", "engine_timeout", "engine_unreachable"):
        hit.overloaded(code)  # not back-pressure (a timed-out worker keeps computing)
    assert hit.limit == 8
    assert hit.adjustments[0]["reason"] == "error engine_overloaded"
    hit.clamp(4)  # the engine reports 4 workers
    assert hit.limit == 4
    hit.clamp(32)  # never raises
    assert hit.limit == 4

    # Loaded from the start: the probe's low-load baseline still sees the queueing.
    loaded = AdaptiveLimiter(32, ceiling=64)
    await _drive(loaded, capacity=8, requests=1500)
    assert loaded.limit < 32

    fixed = AdaptiveLimiter(8, adaptive=False)
    await _drive(fixed, capacity=2, requests=300)
    assert (fixed.limit, fixed.adjustments) == (8, [])


async def test_limit_is_respected_and_summaries_merge() -> None:
    limiter = AdaptiveLimiter(3, adaptive=False)
    peak = 0

    async def one() -> None:
        nonlocal peak
        async with limiter.slot():
            peak = max(peak, limiter.in_flight)
            await asyncio.sleep(0.001)

    await asyncio.gather(*(one() for _ in range(30)))
    assert peak == 3
    assert [size_bucket(n) for n in (1, 2, 3, 250, 256, 257)] == [1, 2, 4, 256, 256, 512]

    adj = {"t_ms": 5.0, "at": 2.0, "limit": 10, "ratio": 1.0, "reason": "latency"}
    a = {
        "adaptive": True,
        "initial": 8,
        "final": 10,
        "max": 10,
        "min": 8,
        "ceiling": 64,
        "adjustments": [adj],
        "started_at": 1.0,
        "finished_at": 3.0,
    }
    b = {
        **a,
        "initial": 10,
        "final": 6,
        "min": 6,
        "adjustments": [adj, {**adj, "at": 4.0, "limit": 6}],
        "started_at": 3.5,
        "finished_at": 5.0,
    }
    merged = merge([a, b, {}])
    assert merged is not None
    assert (merged["initial"], merged["final"], merged["max"], merged["min"]) == (8, 6, 10, 6)
    assert merged["capacity"] is None  # an engine without /meta capacity (0.17.0)
    cap = {"workers": 8, "healthy": 8, "in_flight": 0, "pending": 0, "max_requests": 10000}
    with_cap = merge([{**a, "capacity": cap}, {**b, "capacity": cap}])
    assert with_cap is not None
    assert with_cap["capacity"] == cap  # kept in the run's timing.concurrency
    assert [x["limit"] for x in merged["adjustments"]] == [10, 6]
    assert merge([]) is None


async def test_grows_by_one_per_healthy_window() -> None:
    limiter = AdaptiveLimiter(4, ceiling=64)
    await _drive(limiter, capacity=64, requests=400)
    grows = [a for a in limiter.adjustments if a["reason"] == "latency"]
    assert grows
    limits = [a["limit"] for a in grows]
    assert all(b - a == 1 for a, b in pairwise(limits) if b > a)


def test_capacity_block() -> None:
    meta = {"capacity": {"workers": 8, "healthy": 7, "in_flight": 3, "pending": 0}}
    cap = parse_capacity(meta)
    assert cap == {"workers": 8, "healthy": 7, "in_flight": 3, "pending": 0}
    assert usable_workers(cap) == 7
    assert parse_capacity({"api_version": "0.17.0"}) is None  # 0.17.0: no block
    assert parse_capacity({"capacity": {"workers": 0}}) is None
    assert usable_workers(None) is None


async def test_capacity_unconfigured_or_unreachable() -> None:
    assert await engine_capacity(None) is None
    assert await engine_capacity("http://127.0.0.1:9") is None
