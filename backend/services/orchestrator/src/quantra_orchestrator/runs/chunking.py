"""How a run cuts its market groups into engine requests.

A run groups its trades by market (:func:`~quantra_orchestrator.runs.products.market_key`:
same as-of, curves, indices, surfaces, model). Each engine request prices ONE
group's trades; the question is how many requests a group becomes.

What the engine does with a request (engine 0.17.1, read in its source; see
``docs/portfolio.md``): one request runs on one single-threaded worker process;
the worker builds the request's market once (curve bootstrap, served from a
per-worker in-process LRU cache keyed by the curve's content when it has built
that curve before) and then prices the request's trades one after the other.
Envoy spreads requests over the workers by least-request (no affinity: a
client cannot choose the worker). So splitting a group over ``k`` requests
costs up to ``k`` market builds (one per worker that has not cached it) and
buys up to ``k`` workers of parallelism.

Strategies (``RUN_CHUNKING``, default ``affinity``, chosen by measurement: see
``docs/portfolio.md``, "Grouping and requests"):

* ``fixed``: the behaviour before 0.11.1: requests of ``batch_size`` trades
  cut over the task's trades in order (a request may hold several groups,
  merged by the bundle callables).
* ``split``: every group over every worker: ``min(n, W)`` requests, more (a
  multiple of ``W``) when a request would exceed the product's cap.
* ``affinity``: as few requests per group as the cap allows (one market on as
  few workers as possible); parallelism only comes from different groups.
* ``balanced``: split a group only while it shortens the estimated wall.
  With a per-request cost ``b`` (market build, request handling) and a
  per-trade cost ``c`` of the product, a group of ``n`` trades in ``k``
  requests is ``k*b + n*c`` engine work and ``b + n*c/k`` for its longest
  request; the plan's wall is estimated as the larger of its longest request
  and its total work over ``W`` workers (:func:`balanced_counts`). A large group
  next to small ones is split over the workers; many groups of similar size
  stay one request each; a group whose market is dear against its pricing is
  not split. ``b`` and ``c`` come from the requests the runner has timed
  (:class:`CostModel`), with defaults until it has.

Without the engine's worker count (an engine before 0.17.1) every strategy
falls back to ``fixed``. A run's explicit ``batch_size`` is a cap per request
for every strategy (and the request size of ``fixed``).
"""

from __future__ import annotations

import math
from collections import defaultdict, deque
from collections.abc import Sequence
from dataclasses import dataclass, field
from typing import Final

STRATEGIES: Final[tuple[str, ...]] = ("fixed", "split", "affinity", "balanced")
DEFAULT_STRATEGY: Final[str] = "affinity"

# Cost defaults (engine milliseconds) until the runner has timed requests of a
# product: per request (market build, request decode/encode) and per trade.
DEFAULT_REQUEST_MS: Final[float] = 5.0
DEFAULT_TRADE_MS: Final[float] = 1.0
_OBSERVATIONS: Final[int] = 200


def equal_sizes(n: int, k: int) -> list[int]:
    """``n`` trades in ``k`` requests of equal size (the first ones one larger)."""

    k = max(1, min(k, n))
    base, extra = divmod(n, k)
    return [base + 1 if i < extra else base for i in range(k)]


def _round_up(value: int, multiple: int) -> int:
    return int(math.ceil(value / multiple) * multiple)


def split_count(n: int, workers: int, cap: int) -> int:
    """``split``: ``min(n, W)`` requests, a multiple of ``W`` when the cap needs more."""

    k = min(n, workers)
    if math.ceil(n / k) > cap:
        k = min(n, _round_up(math.ceil(n / cap), workers))
    return k


@dataclass(slots=True)
class CostModel:
    """Per product: engine ms of a request ``b + n*c``, fitted on the runner's timed requests."""

    observations: dict[str, deque[tuple[int, float]]] = field(
        default_factory=lambda: defaultdict(lambda: deque(maxlen=_OBSERVATIONS))
    )

    def record(self, kind: str, trades: int, ms: float) -> None:
        if trades >= 1 and ms >= 0.0:
            self.observations[kind].append((trades, ms))

    def costs(self, kind: str) -> tuple[float, float]:
        """``(per request ms, per trade ms)`` (least squares; defaults when unknown)."""

        obs = list(self.observations.get(kind) or ())
        if len(obs) < 3 or len({n for n, _ in obs}) < 2:  # noqa: PLR2004
            if obs:
                per_trade = sum(ms for _, ms in obs) / max(1, sum(n for n, _ in obs))
                return DEFAULT_REQUEST_MS, max(per_trade, 1e-3)
            return DEFAULT_REQUEST_MS, DEFAULT_TRADE_MS
        mean_n = sum(n for n, _ in obs) / len(obs)
        mean_ms = sum(ms for _, ms in obs) / len(obs)
        var = sum((n - mean_n) ** 2 for n, _ in obs)
        slope = sum((n - mean_n) * (ms - mean_ms) for n, ms in obs) / var
        slope = max(slope, 1e-3)
        intercept = max(0.0, mean_ms - slope * mean_n)
        return intercept, slope


def plan_group_sizes(
    groups: Sequence[int],
    *,
    strategy: str,
    workers: int | None,
    cap: int,
    costs: tuple[float, float] = (DEFAULT_REQUEST_MS, DEFAULT_TRADE_MS),
) -> list[list[int]]:
    """Request sizes per group (``fixed`` is planned by the caller over the whole task)."""

    cap = max(1, cap)
    if strategy == "affinity" or not workers:
        return [equal_sizes(n, math.ceil(n / cap)) for n in groups]
    if strategy == "split":
        return [equal_sizes(n, split_count(n, workers, cap)) for n in groups]
    return [
        equal_sizes(n, k)
        for n, k in zip(groups, balanced_counts(groups, workers, cap, costs), strict=True)
    ]


def balanced_counts(
    groups: Sequence[int], workers: int, cap: int, costs: tuple[float, float]
) -> list[int]:
    """``balanced``: requests per group, split one at a time while the estimated wall drops.

    A group in ``k`` requests costs ``k*b + n*c`` engine ms, its longest request
    ``b + n*c/k``. The estimated wall of a plan is the larger of its longest
    request and its total work over ``W`` workers. Starting from as few
    requests as the cap allows, the group with the longest request is split
    once more while that lowers the estimate by enough to pay for one more
    market build (``W`` x the gain >= ``b``), up to ``min(n, W)`` requests.
    """

    b, c = costs
    counts: list[int] = []
    for n in groups:
        k = max(1, math.ceil(n / cap)) if n else 0
        if k > workers:
            k = min(n, _round_up(k, workers))
        counts.append(k)

    def piece(i: int, k: int) -> float:
        return b + groups[i] * c / k

    def wall(ks: list[int]) -> float:
        live = [i for i, k in enumerate(ks) if k]
        if not live:
            return 0.0
        longest = max(piece(i, ks[i]) for i in live)
        total = sum(ks[i] * piece(i, ks[i]) for i in live)
        return max(longest, total / workers)

    current = wall(counts)
    while True:
        live = [i for i, k in enumerate(counts) if k]
        if not live:
            break
        i = max(live, key=lambda j: piece(j, counts[j]))
        if counts[i] >= min(groups[i], max(workers, counts[i])) or counts[i] >= groups[i]:
            break
        trial = list(counts)
        trial[i] += 1
        estimate = wall(trial)
        # Worth it when the worker time the shorter wall frees (``W`` workers
        # x the gain) pays for the extra market build ``b``.
        if estimate >= current - 1e-9 or (current - estimate) * workers < b:
            break
        counts, current = trial, estimate
    return counts


__all__ = [
    "DEFAULT_STRATEGY",
    "STRATEGIES",
    "CostModel",
    "balanced_counts",
    "equal_sizes",
    "plan_group_sizes",
    "split_count",
]
