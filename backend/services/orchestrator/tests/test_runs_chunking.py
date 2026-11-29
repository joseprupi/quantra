"""How a run cuts its market groups into engine requests (runs/chunking.py)."""

from __future__ import annotations

from quantra_orchestrator.runs.chunking import (
    CostModel,
    equal_sizes,
    plan_group_sizes,
    split_count,
)


def test_equal_sizes() -> None:
    assert equal_sizes(10, 3) == [4, 3, 3]
    assert equal_sizes(2, 8) == [1, 1]
    assert equal_sizes(7, 1) == [7]


def test_split_uses_every_worker_and_multiples_of_workers_above_the_cap() -> None:
    assert split_count(200, 8, 250) == 8
    assert split_count(5, 8, 250) == 5
    # 5,000 trades at most 250 per request: 20 requests -> 24 (a multiple of 8).
    assert split_count(5000, 8, 250) == 24
    assert plan_group_sizes([200], strategy="split", workers=8, cap=250) == [[25] * 8]


def test_affinity_keeps_a_group_in_as_few_requests_as_the_cap_allows() -> None:
    assert plan_group_sizes([200, 600], strategy="affinity", workers=8, cap=250) == [
        [200],
        [200, 200, 200],
    ]


def test_balanced_splits_a_large_group_and_keeps_small_ones_whole() -> None:
    # One big group: every worker.
    assert plan_group_sizes([2000], strategy="balanced", workers=8, cap=250, costs=(5.0, 1.0)) == [
        [250] * 8
    ]
    # Eight similar groups on eight workers: one request each.
    eight = plan_group_sizes([100] * 8, strategy="balanced", workers=8, cap=250, costs=(5.0, 1.0))
    assert eight == [[100]] * 8
    # A big group next to small ones: the big one is split, the small ones not.
    mixed = plan_group_sizes(
        [800, 50, 50], strategy="balanced", workers=8, cap=250, costs=(5.0, 1.0)
    )
    assert len(mixed[0]) > 1
    assert mixed[1] == [50]
    assert mixed[2] == [50]
    # Market building dear against pricing: a small group is split little.
    dear = plan_group_sizes([40], strategy="balanced", workers=8, cap=250, costs=(50.0, 0.5))
    assert dear == [[20, 20]]
    cheap = plan_group_sizes([40], strategy="balanced", workers=8, cap=250, costs=(0.1, 0.5))
    assert len(cheap[0]) == 8


def test_balanced_respects_the_cap() -> None:
    sizes = plan_group_sizes([5000], strategy="balanced", workers=8, cap=250, costs=(5.0, 1.0))
    assert max(sizes[0]) <= 250
    assert len(sizes[0]) % 8 == 0
    assert sum(sizes[0]) == 5000


def test_cost_model_fits_per_request_and_per_trade_costs() -> None:
    model = CostModel()
    assert model.costs("swaps_ir") == (5.0, 1.0)
    for n in (10, 50, 100, 200):
        model.record("swaps_ir", n, 3.0 + 0.5 * n)
    per_request, per_trade = model.costs("swaps_ir")
    assert abs(per_request - 3.0) < 1e-9
    assert abs(per_trade - 0.5) < 1e-9


def test_without_workers_every_strategy_plans_as_few_requests_as_the_cap_allows() -> None:
    assert plan_group_sizes([600], strategy="balanced", workers=None, cap=250) == [[200, 200, 200]]
