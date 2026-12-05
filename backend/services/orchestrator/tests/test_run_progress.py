"""Progress of a run and of a P&L report covers every pass (not only the base valuation)."""

from __future__ import annotations

from quantra_orchestrator.pnl.schemas import PnlProgress
from quantra_orchestrator.runs.api import _scenario_progress
from quantra_orchestrator.runs.schemas import RunProgress


def test_valuation_run_overall_is_the_base_valuation() -> None:
    p = RunProgress.model_validate({"total": 10, "done": 4, "priced": 4})
    assert (p.overall_total, p.overall_done) == (10, 4)
    assert (p.scenarios, p.scenario_total, p.scenario_done) == (0, 0, 0)


def test_sensitivity_run_overall_counts_every_scenario_pass() -> None:
    planned = _scenario_progress(
        100,
        {"scenarios": [{"method": "patched"}, {"method": "refused"}, {"method": "rebuilt"}]},
    )
    assert planned == {"scenarios": 2, "scenario_total": 200, "scenario_done": 0}
    # Base valuation finished, scenarios not started: a third of the way.
    p = RunProgress.model_validate({"total": 100, "done": 100, **planned})
    assert (p.overall_done, p.overall_total) == (100, 300)
    p = RunProgress.model_validate({"total": 100, "done": 100, **planned, "scenario_done": 150})
    assert (p.overall_done, p.overall_total) == (250, 300)


def test_no_scenario_keys_on_other_runs() -> None:
    assert _scenario_progress(5, None) == {}


def test_pnl_progress_estimates_the_passes_until_they_are_queued() -> None:
    runs = {
        "a": {"status": "done", "progress": {"total": 50, "done": 50}},
        "b": {"status": "running", "progress": {"total": 60, "done": 20}},
    }
    p = PnlProgress.model_validate({"stage": "runs", "runs": runs})
    assert p.overall_estimated is True
    assert (p.overall_done, p.overall_total) == (70, 170)  # passes counted as B's 60


def test_pnl_progress_counts_roll_cash_and_factor_passes() -> None:
    runs = {
        "a": {"status": "done", "progress": {"total": 50, "done": 50}},
        "b": {"status": "done", "progress": {"total": 60, "done": 60}},
    }
    roll = {"total": 130, "done": 30, "passes": 3, "status": "running"}
    p = PnlProgress.model_validate({"stage": "roll", "runs": runs, "roll": roll})
    assert p.overall_estimated is False
    assert (p.overall_done, p.overall_total) == (140, 240)
    done = PnlProgress.model_validate({"stage": "finished", "runs": runs, "roll": roll})
    assert done.overall_done == done.overall_total == 240
