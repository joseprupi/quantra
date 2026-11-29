"""The valuation-run worker: ``python -m quantra_orchestrator.runner``.

Same image and settings as the API. The process builds the orchestrator app
(database engines, market-data client, engine client: the same lifespan the
API opens), then loops:

1. re-queue tasks whose runner stopped heart-beating for
   ``RUNNER_STALE_AFTER_S`` (default 300 s; once per task, a second time
   fails it) and finalise runs that have no task left (a cancelled run);
2. claim a queued task of a running run (``SELECT ... FOR UPDATE SKIP
   LOCKED``) and price it;
3. else claim the oldest queued run and split it into tasks (one product
   kind per task; ``RUNNER_TASK_BATCHES`` batches of the run's
   ``batch_size`` for batch products, ``RUNNER_PER_TRADE_TASK`` trades for
   the others), then go back to 2;
   (before 2, every poll steps the active P&L reports: queue the roll pass of
   a report whose two runs are done, compute one whose passes are done; see
   :mod:`quantra_orchestrator.pnl.worker`. The passes are runs of kind
   ``pnl_roll``, executed by step 2 like any run.)
4. sleep ``RUNNER_POLL_S`` (default 1 s) when there is nothing to do.

Up to ``RUNNER_TASKS_IN_FLIGHT`` (default 4) claimed tasks are priced at once
(they share their run's limiter on the engine requests in flight): loading,
assembling and writing one task overlaps another's engine requests. A run's
market groups become engine requests by ``RUN_CHUNKING`` (default
``affinity``; :mod:`quantra_orchestrator.runs.chunking`).

Any number of runner processes can poll the same tables: they share the tasks
of one run. ``--once`` exits when no run is queued or running (tests, one-shot
jobs).
SIGTERM / SIGINT stop the loop after the tasks in flight.
"""

from __future__ import annotations

import argparse
import asyncio
import contextlib
import os
import signal
import socket
import uuid
from collections.abc import Sequence

import structlog

from quantra_orchestrator.app import create_app
from quantra_orchestrator.pnl import store as pnl_store
from quantra_orchestrator.pnl.worker import advance_reports
from quantra_orchestrator.runs import engine_batch, store, trade_blocks
from quantra_orchestrator.runs.chunking import DEFAULT_STRATEGY, STRATEGIES
from quantra_orchestrator.runs.executor import RunDeps, execute_task
from quantra_orchestrator.runs.products import BATCH_CAPS, BATCH_PRODUCTS, HEAVY_KINDS
from quantra_orchestrator.settings import get_orchestrator_settings

_log = structlog.get_logger(__name__)


def _env_float(name: str, default: float) -> float:
    raw = os.environ.get(name)
    try:
        return float(raw) if raw else default
    except ValueError:
        return default


async def run_loop(*, once: bool = False, runner_id: str | None = None) -> int:  # noqa: PLR0912, PLR0915
    """Poll, plan and execute; returns the number of tasks executed."""

    settings = get_orchestrator_settings()
    app = create_app(settings)
    poll_s = _env_float("RUNNER_POLL_S", 1.0)
    stale_s = _env_float("RUNNER_STALE_AFTER_S", 300.0)
    heartbeat_s = _env_float("RUNNER_HEARTBEAT_S", 5.0)
    name = runner_id or f"{socket.gethostname()}-{os.getpid()}-{uuid.uuid4().hex[:6]}"
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGTERM, signal.SIGINT):
        with contextlib.suppress(NotImplementedError, RuntimeError):  # non-Unix
            loop.add_signal_handler(sig, stop.set)
    executed = 0
    async with app.router.lifespan_context(app):
        rw = app.state.app_rw_engine
        ro = app.state.app_ro_engine
        engine = app.state.engine_client
        if rw is None or ro is None or engine is None:
            msg = "the runner needs POSTGRES_DSN_APP_RW, POSTGRES_DSN_APP_RO and an engine target"
            raise SystemExit(msg)
        await trade_blocks.check_engine_schema(settings.engine_http_url)
        _log.info(
            "orchestrator.runner.engine_schema",
            **trade_blocks.engine_schema(),
            trade_blocks=trade_blocks.mode(),
        )
        deps = RunDeps(
            app=app,
            rw=rw,
            ro=ro,
            engine=engine,
            settings=settings,
            runner_id=name,
            heartbeat_s=heartbeat_s,
        )
        task_batches = int(_env_float("RUNNER_TASK_BATCHES", 8))
        per_trade_task = int(_env_float("RUNNER_PER_TRADE_TASK", 100))
        chunking = os.environ.get("RUN_CHUNKING") or DEFAULT_STRATEGY
        if chunking not in STRATEGIES:
            _log.warning("orchestrator.runner.bad_chunking", value=chunking)
            chunking = DEFAULT_STRATEGY
        deps.chunking = chunking
        in_flight_max = max(1, int(_env_float("RUNNER_TASKS_IN_FLIGHT", 4)))
        running: set[asyncio.Task[str]] = set()
        _log.info(
            "orchestrator.runner.started",
            runner=name,
            poll_s=poll_s,
            stale_s=stale_s,
            chunking=chunking,
            tasks_in_flight=in_flight_max,
        )
        while not stop.is_set():
            for done in [t for t in running if t.done()]:
                running.discard(done)
                executed += 1
            task = None
            if len(running) < in_flight_max:
                try:
                    requeued, failed = await store.recover_stale(rw, stale_s)
                    if requeued or failed:
                        _log.warning(
                            "orchestrator.runner.stale_tasks", requeued=requeued, failed=failed
                        )
                    for run_id in await store.runs_to_sweep(ro):
                        await store.maybe_finalize(rw, run_id)
                    # P&L reports: queue their roll pass once both runs are done, and
                    # compute them once the pass is done (cheap when nothing moved).
                    await advance_reports(deps)
                    task = await store.claim_task(rw, name)
                    if task is None:
                        planned = await store.plan_next_run(
                            rw,
                            name,
                            batch_kinds=tuple(BATCH_PRODUCTS),
                            task_batches=task_batches,
                            per_trade_task=per_trade_task,
                            batch_caps=dict(BATCH_CAPS),
                            heavy_kinds=HEAVY_KINDS,
                        )
                        if planned is not None:
                            _log.info("orchestrator.runner.planned", runner=name, **planned)
                            if planned["tasks"] == 0:
                                await store.maybe_finalize(rw, planned["id"])
                            continue
                except Exception:
                    _log.exception("orchestrator.runner.poll_failed")
                    task = None
            if task is not None:
                # Several tasks of a run in flight (RUNNER_TASKS_IN_FLIGHT) share
                # the run's limiter: small tasks do not wait behind each other.
                running.add(asyncio.create_task(execute_task(deps, task)))
                continue
            if not running:
                if (
                    once
                    and not await store.any_active_run(ro)
                    and not await pnl_store.active_report_ids(ro)
                ):
                    break
                with contextlib.suppress(TimeoutError):
                    await asyncio.wait_for(stop.wait(), timeout=poll_s)
                continue
            # Busy (or nothing to claim): wait for a task to finish, or poll again.
            await asyncio.wait(running, timeout=poll_s, return_when=asyncio.FIRST_COMPLETED)
        if running:
            await asyncio.gather(*running, return_exceptions=True)
            executed += len(running)
    # The engine batch client's packing processes (started on first use).
    await asyncio.to_thread(engine_batch.close_pool)
    _log.info("orchestrator.runner.stopped", runner=name, executed=executed)
    return executed


def main(argv: Sequence[str] | None = None) -> None:
    parser = argparse.ArgumentParser(prog="python -m quantra_orchestrator.runner")
    parser.add_argument("--once", action="store_true", help="exit when the queue is empty")
    parser.add_argument("--name", help="runner id recorded on the runs it claims")
    args = parser.parse_args(argv)
    asyncio.run(run_loop(once=args.once, runner_id=args.name))


if __name__ == "__main__":
    main()
