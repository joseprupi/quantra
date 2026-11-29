"""Adaptive concurrency of a run's engine requests (latency gradient, AIMD).

The engine reports no capacity and may sit behind layers of Envoy, so a fixed
number of requests in flight is a guess. A run's limiter starts at the run's
``max_concurrency`` and adjusts it from what the engine does:

* every engine request's latency is recorded under a key (the product kind,
  the market the request prices on, and the trades in the request rounded to
  a power of two: requests of different markets cost the engine differently),
  minus the runner's own event-loop lag at that moment (the runner packs
  requests in Python on the same loop; a response that waited for the loop is
  not the engine's latency; a monitor task measures the lag every 10 ms), and
  the best
  (lowest) median per key is remembered; a key with fewer than 3 requests
  in the window (a cold curve cache, a rare size) is left out;
* the baseline is the median latency at low concurrency (``probe_limit``,
  2): measured over the first ``probe_samples`` (10) requests and again
  every ``probe_every`` (15) windows (Envoy's minRTT), so a runner that
  starts on an already loaded engine still sees the queueing;
* every ``window`` requests (default 20) the controller compares the window's
  median per key with the best median of that key (the window's ratio is the
  median of the keys' ratios, weighted by their samples):

  - ratio <= ``grow_below`` (1.2): the engine absorbs the load. When the
    limit was reached in the window (otherwise more room would change
    nothing) it grows by 1;
  - ratio >= ``shrink_above`` (2.0): requests queue: the limit is halved;
  - in between: unchanged;

* an engine refusal that says every worker is busy (``engine_overloaded``:
  gRPC RESOURCE_EXHAUSTED, or UNAVAILABLE with Envoy's
  ``x-envoy-overloaded``) halves the limit at once (at most once per window);
  the caller re-queues the request after a back-off (it is not a failure of
  the trades). A timeout does not count: the engine keeps computing a request
  after its caller gave up;
* the engine's reported capacity (``/meta`` ``capacity.workers``, engine
  0.17.1) is the initial limit and an upper clamp after a back-off
  (:meth:`clamp`);
* the limit stays within ``[1, ceiling]`` (``PRICING_MAX_CONCURRENCY_CEILING``,
  default 64).

Every change is recorded (``timing.concurrency``: ``initial``, ``final``,
``max``, ``min``, ``adjustments``). With ``adaptive: false`` the limiter is a
plain semaphore of the initial size.
"""

from __future__ import annotations

import asyncio
import contextlib
import statistics
import time
from collections import defaultdict
from collections.abc import AsyncIterator
from typing import Any, Final

# Refusals that say "every worker is busy" (back-pressure). A timeout is not
# one: the engine keeps computing after a client gives up.
OVERLOAD_CODES: Final[frozenset[str]] = frozenset({"engine_overloaded"})
_MAX_ADJUSTMENTS: Final[int] = 500
_MIN_KEY_SAMPLES: Final[int] = 3


def size_bucket(n: int) -> int:
    """Trades per request rounded up to a power of two (latency keys)."""

    bucket = 1
    while bucket < n:
        bucket *= 2
    return bucket


class AdaptiveLimiter:
    """An async limit on requests in flight that follows the engine's latency."""

    def __init__(
        self,
        initial: int,
        *,
        ceiling: int = 64,
        adaptive: bool = True,
        window: int = 20,
        grow_below: float = 1.2,
        shrink_above: float = 2.0,
        probe_limit: int = 2,
        probe_samples: int = 10,
        probe_every: int = 15,
    ) -> None:
        self.ceiling = max(1, ceiling)
        self.initial = max(1, min(initial, self.ceiling))
        self.limit = self.initial
        self.adaptive = adaptive
        self.window = max(4, window)
        self.grow_below = grow_below
        self.shrink_above = shrink_above
        self.in_flight = 0
        self.max_limit = self.limit
        self.min_limit = self.limit
        self.adjustments: list[dict[str, Any]] = []
        self._cond = asyncio.Condition()
        self._samples: dict[str, list[float]] = defaultdict(list)
        self._count = 0
        self._best: dict[str, float] = {}
        self._peak = 0
        self._overload_seen = False
        self._started = time.monotonic()
        self.loop_lag_s = 0.0
        self._monitor: asyncio.Task[None] | None = None
        self.probe_limit = max(1, probe_limit)
        self.probe_samples = max(3, probe_samples)
        self.probe_every = max(1, probe_every)
        self._windows = 0
        self._saved_limit: int | None = None
        self._probe: dict[str, list[float]] = defaultdict(list)
        self._probe_count = 0
        # The engine's reported capacity at the run's start (engine >= 0.17.1).
        self.capacity: dict[str, int] | None = None
        if self.adaptive and self.limit > self.probe_limit:
            self._start_probe()

    # -- the low-load latency (Envoy's minRTT) ----------------------------

    def _start_probe(self) -> None:
        """Measure the latency at low concurrency: the baseline the windows compare to."""

        self._saved_limit = self.limit
        self._probe = defaultdict(list)
        self._probe_count = 0
        self._set(min(self.limit, self.probe_limit), reason="probe", ratio=None)

    def _end_probe(self) -> None:
        for key, samples in self._probe.items():
            if len(samples) >= _MIN_KEY_SAMPLES:
                self._best[key] = statistics.median(samples)
        saved = self._saved_limit or self.initial
        self._saved_limit = None
        self._set(saved, reason="probe done", ratio=None)
        self._reset_window()

    # -- the runner's event-loop lag ---------------------------------------

    def _ensure_monitor(self) -> None:
        if self._monitor is None or self._monitor.done():
            with contextlib.suppress(RuntimeError):
                self._monitor = asyncio.get_running_loop().create_task(self._watch_loop())

    async def _watch_loop(self) -> None:
        """EWMA of how late a 10 ms sleep wakes up (the loop's lag)."""

        period = 0.01
        while True:
            started = time.monotonic()
            await asyncio.sleep(period)
            lag = max(0.0, time.monotonic() - started - period)
            self.loop_lag_s = 0.8 * self.loop_lag_s + 0.2 * lag

    def close(self) -> None:
        if self._monitor is not None:
            self._monitor.cancel()

    # -- slots -------------------------------------------------------------

    @contextlib.asynccontextmanager
    async def slot(self) -> AsyncIterator[None]:
        async with self._cond:
            await self._cond.wait_for(lambda: self.in_flight < self.limit)
            self.in_flight += 1
            self._peak = max(self._peak, self.in_flight)
        try:
            yield
        finally:
            async with self._cond:
                self.in_flight -= 1
                self._cond.notify_all()

    # -- feedback ----------------------------------------------------------

    def record(self, key: str, latency_s: float) -> None:
        if not self.adaptive:
            return
        self._ensure_monitor()
        engine_s = max(latency_s - self.loop_lag_s, latency_s * 0.1)
        if self._saved_limit is not None:
            # Probing: only requests sent at the probe's concurrency count.
            if self.in_flight <= self.probe_limit:
                self._probe[key].append(engine_s)
                self._probe_count += 1
                if self._probe_count >= self.probe_samples:
                    self._end_probe()
            return
        self._samples[key].append(engine_s)
        self._count += 1
        if self._count >= self.window:
            self._close_window()

    def overloaded(self, code: str) -> None:
        """An engine error: halve at once on overload (once per window)."""

        if not self.adaptive or code not in OVERLOAD_CODES or self._overload_seen:
            return
        self._overload_seen = True
        if self._saved_limit is not None:
            self._saved_limit = max(1, self._saved_limit // 2)
            return
        self._set(max(1, self.limit // 2), reason=f"error {code}", ratio=None)

    def clamp(self, workers: int | None, *, reason: str = "capacity") -> None:
        """The engine reports ``workers``: never more in flight than that after a back-off."""

        if not self.adaptive or not workers or workers < 1:
            return
        if self._saved_limit is not None:
            self._saved_limit = min(self._saved_limit, workers)
        elif self.limit > workers:
            self._set(workers, reason=reason, ratio=None)

    def _close_window(self) -> None:
        ratios: list[float] = []
        for key, samples in self._samples.items():
            if len(samples) < _MIN_KEY_SAMPLES:
                continue  # a lone request (a cold curve cache, a rare size) says little
            p50 = statistics.median(samples)
            best = self._best.get(key)
            if best is None:
                self._best[key] = p50  # a key the probe did not see
                best = p50
            ratio = p50 / best if best > 0 else 1.0
            ratios.extend([ratio] * len(samples))
        if not ratios:
            self._reset_window()
            return
        ratio = statistics.median(ratios)
        saturated = self._peak >= self.limit
        if ratio >= self.shrink_above:
            self._set(max(1, self.limit // 2), reason="latency", ratio=ratio)
        elif ratio <= self.grow_below and saturated:
            # Slowly: +1 per healthy window (a fast climb overshoots a busy engine).
            self._set(min(self.ceiling, self.limit + 1), reason="latency", ratio=ratio)
        self._reset_window()
        self._windows += 1
        if self._windows % self.probe_every == 0 and self.limit > self.probe_limit:
            self._start_probe()

    def _reset_window(self) -> None:
        self._samples = defaultdict(list)
        self._count = 0
        self._peak = self.in_flight
        self._overload_seen = False

    def _set(self, limit: int, *, reason: str, ratio: float | None) -> None:
        if limit == self.limit:
            return
        self.limit = limit
        self.max_limit = max(self.max_limit, limit)
        self.min_limit = min(self.min_limit, limit)
        if len(self.adjustments) < _MAX_ADJUSTMENTS:
            self.adjustments.append(
                {
                    "t_ms": round((time.monotonic() - self._started) * 1000.0, 1),
                    "at": time.time(),
                    "limit": limit,
                    "ratio": round(ratio, 3) if ratio is not None else None,
                    "reason": reason,
                }
            )
        # Wake waiters: a raised limit frees slots at once.
        with contextlib.suppress(RuntimeError):
            asyncio.get_running_loop().create_task(self._notify())

    async def _notify(self) -> None:
        async with self._cond:
            self._cond.notify_all()

    def summary(self) -> dict[str, Any]:
        return {
            "adaptive": self.adaptive,
            "initial": self.initial,
            "final": self.limit,
            "max": self.max_limit,
            "min": self.min_limit,
            "ceiling": self.ceiling,
            "capacity": self.capacity,
            "adjustments": list(self.adjustments),
        }


def merge(summaries: list[dict[str, Any]]) -> dict[str, Any] | None:
    """One run's ``timing.concurrency`` from its tasks' limiter summaries."""

    present = [s for s in summaries if s]
    if not present:
        return None
    # Tasks of a run in one runner share its limiter: their summaries repeat
    # the same adjustments.
    seen: set[tuple[Any, ...]] = set()
    adjustments: list[dict[str, Any]] = []
    for adj in sorted(
        (a for s in present for a in s.get("adjustments") or []), key=lambda a: a.get("at", 0)
    ):
        key = (adj.get("at"), adj.get("limit"), adj.get("reason"))
        if key not in seen:
            seen.add(key)
            adjustments.append(adj)
    first = min(present, key=lambda s: s.get("started_at", 0))
    last = max(present, key=lambda s: s.get("finished_at", 0))
    return {
        "adaptive": any(s.get("adaptive") for s in present),
        "initial": first.get("initial"),
        "final": last.get("final"),
        "max": max(int(s.get("max") or 0) for s in present),
        "min": min(int(s.get("min") or 0) for s in present),
        "ceiling": first.get("ceiling"),
        # The engine's /meta capacity read at the start (engine >= 0.17.1).
        "capacity": next((s["capacity"] for s in present if s.get("capacity")), None),
        "adjustments": adjustments[:_MAX_ADJUSTMENTS],
    }


__all__ = ["OVERLOAD_CODES", "AdaptiveLimiter", "merge", "size_bucket"]
