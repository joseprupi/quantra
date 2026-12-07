"""Execute one valuation run: positions -> trades -> grouped engine requests -> results.

The runner process (:mod:`quantra_orchestrator.runner`) claims a queued run and
calls :func:`execute_task` for each task it claims. Steps:

1. Load the run's frozen market snapshot (the same pin the pricing routes use:
   market objects read at the pinned versions, quotes from the frozen values)
   and the book (reporting currency).
2. Resolve the positions in scope (the book, and with ``include_sub_books``
   every book below it; a rerun names its subset), skipping positions that
   already have a result (a re-queued run resumes).
3. Load the trades: a position names the trade record (the row lists and the
   editor show); a portal save's record points at its priced row
   (``request.appId``), which is what gets priced.
4. Every product (:data:`~quantra_orchestrator.runs.products.BATCH_PRODUCTS`):
   group trades by market (:func:`~quantra_orchestrator.runs.products.market_key`),
   assemble + resolve each market once with the route's own code, cut each
   group into engine requests (:mod:`~quantra_orchestrator.runs.chunking`:
   by the engine's workers, or requests of an explicit ``batch_size``),
   largest first, and send them through the product's batch callable, the
   run's limiter bounding the requests in flight. A request the engine (or
   the translator) refuses is split in halves and retried, down to single
   trades, so one bad trade never loses its request.
5. Results are written in chunks (with one pricing-history row per trade,
   ``run_id`` set) and the run's progress is updated after each chunk.
   Cancellation is checked before every batch; a heartbeat keeps the run
   claimed.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import math
import random
import resource
import time
import uuid
from collections import defaultdict
from collections.abc import Callable, Mapping, Sequence
from contextvars import ContextVar
from dataclasses import dataclass, field
from datetime import date
from typing import Any, cast

import structlog
from fastapi import FastAPI, HTTPException
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncEngine

from quantra_common.engine_client import EngineClient, EngineRpc, EngineTimeoutError
from quantra_common.md_client import MdClient
from quantra_orchestrator.engine import map_engine_client_error
from quantra_orchestrator.pnl.cash import cash_in_window
from quantra_orchestrator.portfolio.context import PIN, MarketPin
from quantra_orchestrator.portfolio.pinning import (
    PinnedEngine,
    SnapshotQuoteClient,
    load_market_pin,
    rewrite_pinned,
)
from quantra_orchestrator.pricing._translator import translate_index
from quantra_orchestrator.pricing.history import CURRENT_RUN_ID
from quantra_orchestrator.pricing.market_bundle import PACK_SECONDS, BundleItem
from quantra_orchestrator.runs import (
    engine_batch,
    fb_blocks,
    fixings,
    pool_pack,
    store,
    trade_blocks,
)
from quantra_orchestrator.runs import sensitivity as sens
from quantra_orchestrator.runs.adaptive import AdaptiveLimiter, size_bucket
from quantra_orchestrator.runs.capacity import engine_capacity, usable_workers
from quantra_orchestrator.runs.chunking import DEFAULT_STRATEGY, CostModel, plan_group_sizes
from quantra_orchestrator.runs.pins import derive_pin, is_derived
from quantra_orchestrator.runs.products import (
    BATCH_PRODUCTS,
    BatchProduct,
    PreparedMarket,
    batch_size_for,
    market_key,
    split_result,
)
from quantra_orchestrator.runs.schemas import DEFAULT_BATCH_SIZE, RunConfig
from quantra_orchestrator.settings import OrchestratorSettings
from quantra_orchestrator.tracing.stages import failure_envelope

_log = structlog.get_logger(__name__)

_ROW_CHUNK = 5000
# A block-build task keeps at most this many trade ids per failure reason.
_MAX_FAILED_IDS = 5000
# Product tables without a ``request`` JSON column (no portal save graph).
_NO_REQUEST_TABLES = frozenset({"commodity_swaps"})
# The saved trade body of those tables, built from their columns.
_REQUEST_SQL: dict[str, str] = {
    "commodity_swaps": (
        ", jsonb_build_object('leg1', leg1, 'leg2', leg2, 'common_pricing', common_pricing) "
        "AS request"
    ),
}
# Errors that say nothing about the trades of a batch: splitting would only
# repeat the failure.
_NO_SPLIT_CODES = frozenset(
    {"engine_unavailable", "engine_unreachable", "engine_timeout", "engine_overloaded"}
)
# Back-pressure: a request refused because every engine worker is busy is
# sent again after a jittered back-off (base x 2^attempt, capped), up to this
# many times; only then are its trades marked failed (engine_overloaded).
_BACKPRESSURE_TRIES = 10
_BACKPRESSURE_BASE_S = 0.2
_BACKPRESSURE_CAP_S = 5.0
OVERLOADED = "engine_overloaded"
TIMED_OUT = "engine_timeout"


# --------------------------------------------------------------------------- engine accounting


# The latency key of the engine requests the current coroutine sends
# (product kind and request size); unset: not fed to the limiter.
LATENCY_KEY: ContextVar[str | None] = ContextVar("quantra_run_latency_key", default=None)
# The engine call latencies (s) of the batch being priced (the cost model's input).
CALL_LOG: ContextVar[list[float] | None] = ContextVar("quantra_run_call_log", default=None)


class CountingEngineClient(EngineClient):
    """Counts engine calls and the time spent waiting on them; feeds the limiter."""

    def __init__(self, inner: EngineClient, limiter: AdaptiveLimiter | None = None) -> None:
        self._inner = inner
        self.limiter = limiter
        self.calls = 0
        self.wait_s = 0.0

    async def call(self, rpc: EngineRpc, request_bytes: bytes) -> bytes:
        started = time.monotonic()
        try:
            out = await self._inner.call(rpc, request_bytes)
        except Exception as exc:
            if self.limiter is not None:
                code = failure_envelope(map_engine_client_error(exc))["error"].get("code")
                self.limiter.overloaded(str(code))
            raise
        finally:
            self.calls += 1
            elapsed = time.monotonic() - started
            self.wait_s += elapsed
            log = CALL_LOG.get()
            if log is not None:
                log.append(elapsed)
        key = LATENCY_KEY.get()
        if self.limiter is not None and key is not None:
            self.limiter.record(key, time.monotonic() - started)
        return out

    async def close(self) -> None:  # the runner owns the inner client
        return None


# --------------------------------------------------------------------------- data


@dataclass(slots=True)
class Position:
    id: str
    seq: int
    book_id: str
    product_kind: str
    trade_id: str
    quantity: float


@dataclass(slots=True)
class Entry:
    position: Position
    priced_id: str | None = None
    name: str | None = None
    currency: str | None = None
    request: dict[str, Any] | None = None
    # Stored trade blocks (:mod:`.trade_blocks`): the stored blocks by market
    # context, the group key; ``partial``: ``request`` holds only the routing
    # fields (no saved body read). ``record_at`` / ``priced_at``: the trade's
    # version (``updated_at`` of the record and of the priced row, read with
    # the body and name the block is built from).
    blocks: dict[str, Any] | None = None
    block: Any = None
    mkey: str | None = None
    partial: bool = False
    record_at: Any = None
    priced_at: Any = None


@dataclass(slots=True)
class Outcome:
    status: str  # priced | refused | failed
    result: dict[str, Any] | None = None
    error: dict[str, Any] | None = None
    history_id: str | None = None
    batch_size: int | None = None


@dataclass(slots=True)
class ProductStats:
    path: str
    trades: int = 0
    markets: int = 0
    batches: int = 0
    splits: int = 0
    engine_requests: int = 0
    wall_ms: float = 0.0
    preflight_refused: int = 0
    preflight_probes: int = 0
    preflight_overruled: int = 0
    backpressure: int = 0
    groups: int = 0
    # Phases of the task (ms): loading trades, market preparation, fixing
    # pre-flight, own-path packing (bundle products only: swaps, bonds, CDS,
    # swaptions) and the engine phase (requests + decoding).
    load_ms: float = 0.0
    prepare_ms: float = 0.0
    preflight_ms: float = 0.0
    pack_ms: float = 0.0
    engine_phase_ms: float = 0.0
    chunking: str | None = None
    workers: int | None = None
    cost_request_ms: float | None = None
    cost_trade_ms: float | None = None
    request_ms: list[float] = field(default_factory=list)
    request_trades: list[int] = field(default_factory=list)
    # What went through the engine's batch client (:mod:`.engine_batch`).
    client: str | None = None
    client_trades: int = 0
    client_groups: int = 0
    client_calls: int = 0
    client_retries: int = 0
    client_splits: int = 0
    client_failed: int = 0
    client_wall_ms: float = 0.0
    client_pack_ms: float = 0.0
    client_build_ms: float = 0.0
    client_decode_ms: float = 0.0
    client_request_ms: list[float] = field(default_factory=list)
    # Stored trade blocks (:mod:`.trade_blocks`; None = not used).
    blocks: str | None = None
    blocks_built: int = 0
    blocks_reused: int = 0
    blocks_from_store: int = 0
    blocks_written: int = 0
    blocks_write_errors: int = 0
    blocks_loaded: int = 0
    blocks_build_failed: int = 0
    # block_build runs: code -> {count, message, trades (ids, capped)}
    blocks_failures: dict[str, dict[str, Any]] = field(default_factory=dict)
    blocks_template_ms: float = 0.0
    blocks_translate_ms: float = 0.0
    blocks_pack_ms: float = 0.0
    blocks_lookup_ms: float = 0.0
    blocks_assemble_ms: float = 0.0
    blocks_decode_ms: float = 0.0
    blocks_fallback: int = 0
    blocks_stale: int = 0
    blocks_stored_hits: int = 0
    blocks_body_loads: int = 0
    blocks_db_read_ms: float = 0.0
    blocks_store_ms: float = 0.0
    request_bytes: list[int] = field(default_factory=list)
    response_bytes: int = 0


@dataclass(slots=True)
class _ClientGroup:
    """One market group handed to the engine's batch client."""

    group: list[tuple[Entry, PreparedMarket]]
    trades: list[Any]
    rpc: EngineRpc
    method: str
    request: Any


class _ClientHooks:
    """The batch client's ``on_call`` / ``on_result``, run on the client's thread.

    ``on_result`` decodes each priced chunk with the product's decoder as it
    arrives and hands the results to the event loop (``record``); a chunk that
    does not decode is kept in ``undecoded`` for the own path. ``calls``:
    ``(trades, seconds, error)`` per call attempt, read once the batch returned.
    """

    def __init__(
        self,
        loop: asyncio.AbstractEventLoop,
        codec: engine_batch.Codec,
        planned: list[_ClientGroup],
        record: Callable[[_ClientGroup, int, int, Sequence[Any]], None],
    ) -> None:
        self._loop = loop
        self._codec = codec
        self._planned = planned
        self._record = record
        self.calls: list[tuple[int, float, Any]] = []
        self.undecoded: list[tuple[int, int, int]] = []
        self.priced: list[tuple[int, int, int]] = []
        self.decode_s = 0.0

    def unpriced(self, group: int) -> list[tuple[int, int]]:
        """The trade ranges of ``group`` no ``on_result`` recorded (the gaps)."""

        out: list[tuple[int, int]] = []
        at = 0
        for start, end in sorted((s, e) for g, s, e in self.priced if g == group):
            if start > at:
                out.append((at, start))
            at = max(at, end)
        size = len(self._planned[group].trades)
        if at < size:
            out.append((at, size))
        return out

    def on_call(  # noqa: PLR0917 -- the batch client calls it with six positional values
        self,
        method: str,
        group: int,
        start: int,
        end: int,
        seconds: float,
        error: Any,  # noqa: ANN401 -- the module's QuantraError
    ) -> None:
        del method, group
        self.calls.append((end - start, seconds, error))

    def on_result(self, group: int, start: int, end: int, data: bytes) -> None:
        plan = self._planned[group]
        market = plan.group[0][1]
        started = time.perf_counter()
        try:
            results = self._codec.decode(
                data, plan.trades[start:end], plan.rpc, market.resolved, market.shared_inputs
            )
        except Exception:
            self.undecoded.append((group, start, end))
            return
        finally:
            self.decode_s += time.perf_counter() - started
        self.priced.append((group, start, end))
        self._loop.call_soon_threadsafe(self._record, plan, start, end, results)


@dataclass
class RunDeps:
    """What a runner process hands :func:`execute_run`."""

    app: FastAPI
    rw: AsyncEngine
    ro: AsyncEngine
    engine: EngineClient
    settings: OrchestratorSettings
    runner_id: str
    heartbeat_s: float = 5.0
    flush_every: int = 250
    contexts: dict[str, RunContext] = field(default_factory=dict)
    # (calendar, as_of) -> business days around it (the fixing pre-flight).
    calendars: dict[tuple[int, date], tuple[date, date, frozenset[date]] | None] = field(
        default_factory=dict
    )
    # How market groups become engine requests (:mod:`.chunking`), and the
    # engine cost per request / per trade the runner has measured.
    chunking: str = DEFAULT_STRATEGY
    costs: CostModel = field(default_factory=CostModel)
    # Tasks of one run in flight together load its context once.
    context_lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    # The engine batch client: one call at a time per runner (RUN_BATCH_SERIAL)
    # (each keeps the engine's workers busy on its own).
    client_lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    # Sensitivity runs: the scenario requests in flight per run in this runner
    # (the engine's workers; not the adaptive limiter, whose latency rule reads
    # the queueing of many large scenario requests as overload).
    sens_slots: dict[str, asyncio.Semaphore] = field(default_factory=dict)


# --------------------------------------------------------------------------- helpers


def classify(exc: BaseException) -> tuple[str, dict[str, Any], bool]:
    """``(status, error, splittable)`` of a failed batch or trade."""

    mapped = exc if isinstance(exc, HTTPException) else map_engine_client_error(exc)
    envelope = failure_envelope(mapped)["error"]
    code = str(envelope.get("code") or f"http_{mapped.status_code}")
    error: dict[str, Any] = {"code": code, "message": str(envelope.get("error") or "")}
    details = envelope.get("details")
    if isinstance(details, list) and details:
        error["details"] = details[:5]
        first = details[0]
        if isinstance(first, dict) and isinstance(first.get("field"), str):
            error["field"] = first["field"]
    if not isinstance(exc, HTTPException):
        error.setdefault("details", [])
        error["details"].append({"exception": type(exc).__name__, "text": str(exc)[:500]})
    status = result_status(mapped.status_code, code)
    return status, error, code not in _NO_SPLIT_CODES


def result_status(http_status: int, code: str) -> str:
    """``refused`` (4xx), ``timed_out`` (the engine deadline passed) or ``failed``."""

    if code == TIMED_OUT:
        return "timed_out"
    return "refused" if 400 <= http_status < 500 else "failed"  # noqa: PLR2004


_CURRENCY_KEYS = ("npv_currency", "currency", "reporting_currency")


def result_currency(result: dict[str, Any] | None) -> str | None:
    """The currency a result states its NPV in (an FX forward: the reporting currency)."""

    for key in _CURRENCY_KEYS:
        value = (result or {}).get(key)
        if isinstance(value, str) and len(value) == 3 and value.isalpha():  # noqa: PLR2004
            return value.upper()
    return None


def fx_table(pin: MarketPin, rows: Sequence[dict[str, Any]]) -> dict[tuple[str, str], float]:
    """``(base, quote) -> rate`` from the snapshot's pinned FX spots (+ inverse pairs)."""

    table: dict[tuple[str, str], float] = {}
    for row in rows:
        base, quote = row.get("base_currency"), row.get("quote_currency")
        if not isinstance(base, str) or not isinstance(quote, str):
            continue
        rate = row.get("rate")
        if rate is None and row.get("quote_id"):
            hit = pin.quotes.get((str(row["quote_id"]), pin.as_of))
            rate = hit[0] if hit is not None else None
        if not isinstance(rate, int | float) or not math.isfinite(rate) or rate <= 0:
            continue
        table.setdefault((base, quote), float(rate))
        table.setdefault((quote, base), 1.0 / float(rate))
    return table


def convert(
    value: float | None, currency: str | None, target: str, fx: dict[tuple[str, str], float]
) -> tuple[float | None, float | None, bool]:
    """``(value in target, rate, missing)``."""

    if value is None:
        return None, None, False
    if currency is None:
        return None, None, True
    if currency == target:
        return value, 1.0, False
    rate = fx.get((currency, target))
    if rate is None:
        return None, None, True
    return value * rate, rate, False


def _request_id() -> str | None:
    value = structlog.contextvars.get_contextvars().get("request_id")
    return value if isinstance(value, str) and value else None


def _request_summary(trades: list[int], ms: list[float]) -> dict[str, Any] | None:
    """Sizes and engine latencies of a task's single-call requests (timing)."""

    if not ms:
        return None
    ordered = sorted(ms)
    return {
        "count": len(ms),
        "trades": sum(trades),
        "min_trades": min(trades),
        "max_trades": max(trades),
        "engine_ms": round(sum(ms), 1),
        "p50_ms": ordered[len(ordered) // 2],
        "max_ms": ordered[-1],
    }


# --------------------------------------------------------------------------- the run


@dataclass(slots=True)
class RunContext:
    """What every task of one run reads: the pinned market, the book currency, the config."""

    run_id: str
    owner: str
    as_of: date
    snapshot_id: str
    config: RunConfig
    book_currency: str
    pin: MarketPin
    fx: dict[tuple[str, str], float]
    # The pin is not the snapshot as is (a P&L roll / factor pass): the
    # per-trade routes get it directly instead of validating the snapshot date.
    derived: bool = False
    # A P&L cash pass: keep the signed sum of the flows paid in (after, until]
    # as ``measures.cash`` instead of storing the flows.
    cash_window: tuple[date, date] | None = None
    # The run's engine requests in flight, shared by its tasks in this runner.
    limiter: AdaptiveLimiter | None = None


@dataclass
class _RunState:
    run_id: str
    owner: str
    as_of: date
    snapshot_id: str
    config: RunConfig
    book_currency: str
    pin: MarketPin
    fx: dict[tuple[str, str], float]
    progress: dict[str, int]
    derived: bool = False
    cash_window: tuple[date, date] | None = None
    pending_results: list[dict[str, Any]] = field(default_factory=list)
    pending_history: list[dict[str, Any]] = field(default_factory=list)
    stats: dict[str, ProductStats] = field(default_factory=dict)
    cancel: bool = False
    lost: bool = False

    @classmethod
    def of(cls, ctx: RunContext) -> _RunState:
        return cls(
            run_id=ctx.run_id,
            owner=ctx.owner,
            as_of=ctx.as_of,
            snapshot_id=ctx.snapshot_id,
            config=ctx.config,
            book_currency=ctx.book_currency,
            pin=ctx.pin,
            fx=ctx.fx,
            progress={
                "total": 0,
                "done": 0,
                "priced": 0,
                "refused": 0,
                "failed": 0,
                "timed_out": 0,
            },
            derived=ctx.derived,
            cash_window=ctx.cash_window,
        )


def _cash_window(spec: object) -> tuple[date, date] | None:
    window = spec.get("cash_window") if isinstance(spec, dict) else None
    if not isinstance(window, dict):
        return None
    return date.fromisoformat(str(window["after"])), date.fromisoformat(str(window["until"]))


async def load_run_context(deps: RunDeps, task: dict[str, Any]) -> RunContext:
    """The run's pinned market + book currency (cached per run in the runner process)."""

    async with deps.context_lock:
        return await _load_run_context(deps, task)


async def _load_run_context(deps: RunDeps, task: dict[str, Any]) -> RunContext:
    run_id = str(task["run_id"])
    cached = deps.contexts.get(run_id)
    if cached is not None:
        return cached
    owner = str(task["owner_uid"])
    base = await load_market_pin(
        ro_engine=deps.ro, owner_uid=owner, snapshot_id=str(task["market_snapshot_id"])
    )
    run_as_of = task.get("as_of")
    as_of = run_as_of if isinstance(run_as_of, date) else base.as_of
    spec = task.get("pin")
    pin = await derive_pin(deps.ro, owner, base, as_of, spec if isinstance(spec, dict) else None)
    book = await store.book_for_run(deps.ro, owner, str(task["book_id"]))
    sql, _tables = rewrite_pinned(
        "SELECT id, base_currency, quote_currency, rate, quote_id FROM app.fx_spots AS f",
        pin.snapshot_id,
        pin.overrides,
    )
    async with deps.ro.connect() as conn:
        fx_rows = [dict(r) for r in (await conn.execute(text(sql))).mappings().all()]
    ctx = RunContext(
        run_id=run_id,
        owner=owner,
        as_of=pin.as_of,
        snapshot_id=pin.snapshot_id,
        config=RunConfig.model_validate(task.get("config") or {}),
        book_currency=str(book["currency"]),
        pin=pin,
        fx=fx_table(pin, fx_rows),
        derived=is_derived(pin, base.as_of),
        cash_window=_cash_window(spec),
    )
    config = ctx.config
    # Stored blocks only against an engine of the same schema (GET /meta schema_hash).
    await trade_blocks.check_engine_schema(deps.settings.engine_http_url, max_age_s=30.0)
    initial = config.max_concurrency or deps.settings.pricing_max_concurrency
    capacity = (
        await engine_capacity(deps.settings.engine_http_url)
        if config.adaptive_concurrency
        else None
    )
    workers = usable_workers(capacity)
    ctx.limiter = AdaptiveLimiter(
        workers or initial,
        ceiling=deps.settings.pricing_max_concurrency_ceiling,
        adaptive=config.adaptive_concurrency,
    )
    ctx.limiter.capacity = capacity
    if len(deps.contexts) >= 8:  # noqa: PLR2004 -- a few runs at a time
        deps.contexts.pop(next(iter(deps.contexts)))
    deps.contexts[run_id] = ctx
    return ctx


class TaskExecutor:
    """Prices one task of a run (one product kind, a slice of the run's positions)."""

    def __init__(self, deps: RunDeps, task: dict[str, Any]) -> None:
        self.deps = deps
        self.task = task
        self.run_id = str(task.get("run_id") or task.get("id"))
        self.task_id = str(task.get("task_id") or "")
        self.engine = CountingEngineClient(deps.engine)
        self.flush_lock = asyncio.Lock()
        self.flush_wanted = asyncio.Event()
        self.writer_stop = False
        self.write_s = 0.0
        self.state: _RunState | None = None
        self.limiter: AdaptiveLimiter | None = None
        self.limiter_started = time.time()
        self.run_kind = str(task.get("run_kind") or "valuation")
        # Stored trade blocks: per market, (market, rpc, request template, context);
        # the blocks of this task by (priced id, context); built ones to write.
        self.block_templates: dict[
            int, tuple[PreparedMarket, EngineRpc, fb_blocks.Template, str]
        ] = {}
        self.block_cache: dict[tuple[str, str], fb_blocks.Block] = {}
        self.block_rows: list[tuple[Entry, fb_blocks.Block, str]] = []
        self.block_writes: list[asyncio.Task[None]] = []
        # Write built blocks back (store mode); False for scratch builds.
        self.store_blocks = True
        # Sensitivity runs: the bump and scenarios, the base NPV / currency per
        # position, the priced market groups per product, the deltas so far.
        spec = task.get("sensitivity")
        self.sens_spec: dict[str, Any] | None = spec if isinstance(spec, dict) else None
        self.base_npv: dict[str, float] = {}
        self.base_ccy: dict[str, str | None] = {}
        self.sens_groups: dict[str, list[list[list[tuple[Entry, PreparedMarket]]]]] = defaultdict(
            list
        )
        self.sens_acc: dict[str, dict[str, Any]] = {}
        # Re-queued sensitivity task: positions whose stored base result is kept
        # (npv, currency) and whose scenarios are priced again.
        self.sens_redo: dict[str, tuple[float, str | None]] = {}
        # Progress of the scenario passes: position x scenario valuations
        # recorded by this task (``counted``), not yet written (``pending``).
        self.sens_units_counted = 0
        self.sens_units_pending = 0
        self.sens_stats: dict[str, Any] = {
            "ours_s": 0.0,
            "engine_s": 0.0,
            "decode_s": 0.0,
            "prep_s": 0.0,
            "rebuild_s": 0.0,
            "write_s": 0.0,
            "request_bytes": 0,
            "response_bytes": 0,
            "scenarios": {},
        }

    # -- top level -------------------------------------------------------------

    async def execute(self) -> str:  # noqa: PLR0915 -- the task's life cycle
        """Price the task; returns its final status (``done`` / ``cancelled`` / ``failed``)."""

        started = time.monotonic()
        token = CURRENT_RUN_ID.set(self.run_id)
        heartbeat: asyncio.Task[None] | None = None
        writer: asyncio.Task[None] | None = None
        status, error = "done", None
        try:
            try:
                ctx = await load_run_context(self.deps, self.task)
            except HTTPException as exc:
                _status, error, _split = classify(exc)
                await self._finish("failed", started, error=error)
                return "failed"
            self.state = _RunState.of(ctx)
            self.limiter = ctx.limiter
            self.engine.limiter = ctx.limiter
            self.limiter_started = time.time()
            heartbeat = asyncio.create_task(self._heartbeat())
            writer = asyncio.create_task(self._writer())
            positions = await self._positions()
            await self._process(positions)
            await self._drain_block_writes()
            if self.run_kind == "sensitivity" and not self._st.lost:
                await self._write_sensitivities()
            status = "cancelled" if self._st.cancel else "done"
        except Exception as exc:
            _log.exception("orchestrator.runner.task_failed", run_id=self.run_id, task=self.task_id)
            status = "failed"
            error = {"code": "run_failed", "message": f"{type(exc).__name__}: {exc}"[:1000]}
        finally:
            if writer is not None:
                # Let a write in progress finish; the final flush below writes the rest.
                self.writer_stop = True
                self.flush_wanted.set()
                with contextlib.suppress(Exception):
                    await writer
            with contextlib.suppress(Exception):
                await self._drain_block_writes()
            if heartbeat is not None:
                heartbeat.cancel()
                with contextlib.suppress(asyncio.CancelledError, Exception):
                    await heartbeat
            CURRENT_RUN_ID.reset(token)
        if self.state is not None and self.state.lost:
            _log.warning("orchestrator.runner.task_lost", run_id=self.run_id, task=self.task_id)
            return "lost"
        if self.run_kind == "sensitivity" and status == "done":
            # The scenario passes of positions that never reached them (refused
            # at the base, no curve bumped by a scenario) are done too.
            expected = len(self.task["position_ids"]) * self._scenario_count()
            self.sens_units_pending += max(0, expected - self.sens_units_counted)
        try:
            await self._flush()
        except Exception as exc:
            _log.exception("orchestrator.runner.flush_failed", run_id=self.run_id)
            status = "failed"
            error = {"code": "run_failed", "message": f"{type(exc).__name__}: {exc}"[:1000]}
        await self._finish(status, started, error=error)
        return status

    async def _positions(self) -> list[Position]:
        task = self.task
        ids: list[str] = [str(p) for p in task["position_ids"]]
        seq_of = dict(zip(ids, (int(x) for x in task["seqs"]), strict=True))
        async with self.deps.ro.connect() as conn:
            rows = (
                (
                    await conn.execute(
                        text(
                            "SELECT p.id::text AS id, p.book_id::text AS book_id, "
                            "p.product_kind, p.trade_id::text AS trade_id, p.quantity "
                            "FROM app.positions AS p WHERE p.owner_uid = :owner "
                            "AND p.id = ANY(CAST(:ids AS uuid[]))"
                        ),
                        {"owner": self._st.owner, "ids": ids},
                    )
                )
                .mappings()
                .all()
            )
        done = await store.done_position_ids(self.deps.ro, self.run_id, ids)
        if self.run_kind == "sensitivity" and done:
            # A re-queued task: positions whose base result is stored but whose
            # deltas are not are priced again (base kept, scenarios redone).
            self.sens_redo = await store.sensitivity_redo_ids(self.deps.ro, self.run_id, ids)
            done -= set(self.sens_redo)
        return sorted(
            (
                Position(
                    id=str(r["id"]),
                    seq=seq_of[str(r["id"])],
                    book_id=str(r["book_id"]),
                    product_kind=str(r["product_kind"]),
                    trade_id=str(r["trade_id"]),
                    quantity=float(r["quantity"]),
                )
                for r in rows
                if str(r["id"]) not in done
            ),
            key=lambda p: p.seq,
        )

    # -- processing ------------------------------------------------------------

    async def _process(self, positions: list[Position]) -> None:
        by_kind: dict[str, list[Position]] = defaultdict(list)
        for p in positions:
            by_kind[p.product_kind].append(p)
        for kind, kind_positions in by_kind.items():
            if self._st.cancel or self._st.lost:
                return
            kind_started = time.monotonic()
            calls_before = self.engine.calls
            stats = self._st.stats.setdefault(kind, ProductStats(path="batch"))
            if trade_blocks.enabled(kind):
                entries, rest = await self._load_stored(kind, kind_positions, stats)
                loaded = await self._load_entries(kind, rest) if rest else []
                stats.blocks_loaded += len(loaded)
                entries += loaded
            else:
                entries = await self._load_entries(kind, kind_positions)
            if self.run_kind == "block_build":
                stats.load_ms += (time.monotonic() - kind_started) * 1000.0
                stats.trades += len(kind_positions)
                await self._build_kind(BATCH_PRODUCTS[kind], entries, stats)
                stats.wall_ms += (time.monotonic() - kind_started) * 1000.0
                continue
            stats.load_ms += (time.monotonic() - kind_started) * 1000.0
            stats.trades += len(kind_positions)
            pack_log = [0.0]
            pack_token = PACK_SECONDS.set(pack_log)
            try:
                await self._run_batch_kind(BATCH_PRODUCTS[kind], entries, stats)
                if self.run_kind == "sensitivity":
                    await self._run_scenarios(BATCH_PRODUCTS[kind], stats)
            finally:
                PACK_SECONDS.reset(pack_token)
            stats.pack_ms += pack_log[0] * 1000.0
            stats.engine_requests += self.engine.calls - calls_before
            stats.wall_ms += (time.monotonic() - kind_started) * 1000.0

    async def _load_entries(self, kind: str, positions: list[Position]) -> list[Entry]:
        """Resolve each position's trade record and priced row; refuse the missing ones."""

        entries = [Entry(position=p) for p in positions]
        trade_ids = sorted({p.trade_id for p in positions})
        records: dict[str, dict[str, Any]] = {}
        async with self.deps.ro.connect() as conn:
            for i in range(0, len(trade_ids), _ROW_CHUNK):
                chunk = trade_ids[i : i + _ROW_CHUNK]
                rows = (
                    (
                        await conn.execute(
                            text(
                                "SELECT id::text AS id, name, display_name, currency, "
                                "updated_at, deleted_at IS NOT NULL AS deleted, "
                                + (
                                    "NULL AS wrapper, NULL AS app_id "
                                    if kind in _NO_REQUEST_TABLES
                                    else "request->>'__wrapper__' AS wrapper, "
                                    "request->>'appId' AS app_id "
                                )
                                + f"FROM app.{kind} WHERE owner_uid = :owner "
                                "AND id = ANY(CAST(:ids AS uuid[]))"
                            ),
                            {"owner": self._st.owner, "ids": chunk},
                        )
                    )
                    .mappings()
                    .all()
                )
                records.update({str(r["id"]): dict(r) for r in rows})
        priced_ids: dict[str, str] = {}
        for entry in entries:
            rec = records.get(entry.position.trade_id)
            if rec is None or rec["deleted"]:
                continue
            entry.name = rec.get("display_name") or rec.get("name")
            entry.currency = rec.get("currency")
            entry.record_at = rec.get("updated_at")
            if rec.get("wrapper") == "true":
                app_id = rec.get("app_id")
                try:
                    priced_ids[entry.position.trade_id] = str(uuid.UUID(str(app_id)))
                except ValueError:
                    continue
            else:
                priced_ids[entry.position.trade_id] = entry.position.trade_id
        wanted = sorted(set(priced_ids.values()))
        priced: dict[str, dict[str, Any]] = {}
        with_request = True
        async with self.deps.ro.connect() as conn:
            for i in range(0, len(wanted), _ROW_CHUNK):
                chunk = wanted[i : i + _ROW_CHUNK]
                rows = (
                    (
                        await conn.execute(
                            text(
                                "SELECT id::text AS id, name, currency, updated_at, "  # noqa: S608
                                "deleted_at IS NOT NULL AS deleted"
                                + (_REQUEST_SQL.get(kind, ", request") if with_request else "")
                                + f" FROM app.{kind} WHERE owner_uid = :owner "
                                "AND id = ANY(CAST(:ids AS uuid[]))"
                            ),
                            {"owner": self._st.owner, "ids": chunk},
                        )
                    )
                    .mappings()
                    .all()
                )
                priced.update({str(r["id"]): dict(r) for r in rows})
        ready: list[Entry] = []
        for entry in entries:
            pid = priced_ids.get(entry.position.trade_id)
            row = priced.get(pid) if pid is not None else None
            if row is None or row["deleted"]:
                what = "trade" if pid is None else "priced row of the trade"
                self._add(
                    entry,
                    Outcome(
                        "refused",
                        error={
                            "code": "trade_not_found",
                            "message": (
                                f"The {what} {pid or entry.position.trade_id} held by position "
                                f"{entry.position.id} no longer exists."
                            ),
                            "details": [
                                {
                                    "product_kind": kind,
                                    "trade_id": entry.position.trade_id,
                                    "priced_trade_id": pid,
                                }
                            ],
                        },
                    ),
                )
                continue
            entry.priced_id = pid
            entry.currency = entry.currency or row.get("currency")
            entry.name = entry.name or row.get("name")
            entry.priced_at = row.get("updated_at")
            if with_request:
                req = row.get("request")
                entry.request = req if isinstance(req, dict) else {}
                if trade_blocks.enabled(kind):
                    entry.mkey = trade_blocks.group_key(market_key(kind, entry.request))
            ready.append(entry)
        await self._maybe_flush()
        return ready

    # -- batch path ------------------------------------------------------------

    async def _prepare(self, product: BatchProduct, priced_id: str) -> PreparedMarket:
        st = self._st
        ro = cast("AsyncEngine", PinnedEngine(self.deps.ro, st.pin))
        md = cast("MdClient", SnapshotQuoteClient(st.pin))
        return await product.prepare(
            priced_id,
            as_of=st.as_of,
            owner=st.owner,
            ro=ro,
            md=md,
            include_flows=st.config.include_flows,
        )

    async def _markets(
        self, product: BatchProduct, group: list[Entry]
    ) -> list[tuple[Entry, PreparedMarket | None, BaseException | None]]:
        """Assemble the group's market once; on failure tell a market error from a trade's."""

        try:
            market = await self._prepare(product, cast("str", group[0].priced_id))
            return [(e, market, None) for e in group]
        except Exception as first_exc:
            if len(group) == 1:
                return [(group[0], None, first_exc)]
            first_code = classify(first_exc)[1]["code"]
            try:
                await self._prepare(product, cast("str", group[1].priced_id))
            except Exception as second_exc:
                if classify(second_exc)[1]["code"] == first_code:
                    # The market itself cannot be assembled: one error for all.
                    return [(e, None, first_exc) for e in group]
            out: list[tuple[Entry, PreparedMarket | None, BaseException | None]] = []
            for entry in group:
                try:
                    out.append(
                        (entry, await self._prepare(product, cast("str", entry.priced_id)), None)
                    )
                except Exception as exc:
                    out.append((entry, None, exc))
            return out

    async def _run_batch_kind(
        self, product: BatchProduct, entries: list[Entry], stats: ProductStats
    ) -> None:
        groups: dict[str, list[Entry]] = defaultdict(list)
        for entry in entries:
            groups[entry.mkey or market_key(product.kind, entry.request or {})].append(entry)
        stats.markets += len(groups)
        ready_groups: list[list[tuple[Entry, PreparedMarket]]] = []
        for group in groups.values():
            ready: list[tuple[Entry, PreparedMarket]] = []
            t_prep = time.monotonic()
            prepared = await self._markets(product, group)
            stats.prepare_ms += (time.monotonic() - t_prep) * 1000.0
            for entry, market, exc in prepared:
                if market is None:
                    status, error, _split = classify(cast("BaseException", exc))
                    self._add(entry, Outcome(status, error=error))
                else:
                    ready.append((entry, market))
            await self._maybe_flush()
            if product.kind in fixings.FIXING_KINDS and ready:
                t_pre = time.monotonic()
                ready = await self._preflight_fixings(product, ready, stats)
                stats.preflight_ms += (time.monotonic() - t_pre) * 1000.0
            # A group whose trades resolved to different market objects (a
            # market error on one trade made the others prepare one by one).
            by_market: dict[int, list[tuple[Entry, PreparedMarket]]] = defaultdict(list)
            for pair in ready:
                by_market[id(pair[1])].append(pair)
            ready_groups.extend(g for g in by_market.values() if g)
        t_engine = time.monotonic()
        try:
            await self._send_groups(product, ready_groups, stats)
        finally:
            stats.engine_phase_ms += (time.monotonic() - t_engine) * 1000.0

    async def _send_groups(
        self,
        product: BatchProduct,
        ready_groups: list[list[tuple[Entry, PreparedMarket]]],
        stats: ProductStats,
    ) -> None:
        st = self._st
        if ready_groups and (
            trade_blocks.enabled(product.kind)
            or (self.run_kind == "sensitivity" and product.kind in trade_blocks.KINDS)
        ):
            await self._price_blocks(product, ready_groups, stats)
            return
        if pool_pack.enabled() and product.kind in engine_batch.CODECS and ready_groups:
            await self._price_own_pool(product, ready_groups, stats)
            return
        if ready_groups and engine_batch.use_client(
            product.kind, sum(len(g) for g in ready_groups)
        ):
            ready_groups = await self._price_with_client(product, ready_groups, stats)
            if not ready_groups:
                return
        batches = self._plan_requests(product, ready_groups, stats)
        limiter = self._limiter

        async def one(batch: list[tuple[Entry, PreparedMarket]]) -> None:
            async with limiter.slot():
                if st.cancel or st.lost:
                    return
                LATENCY_KEY.set(
                    f"{product.kind}:{id(batch[0][1]) % 1_000_003}:{size_bucket(len(batch))}"
                )
                await self._price_batch(product, batch, stats)
                await self._maybe_flush()

        await asyncio.gather(*(one(b) for b in batches))

    async def _price_with_client(
        self,
        product: BatchProduct,
        groups: list[list[tuple[Entry, PreparedMarket]]],
        stats: ProductStats,
    ) -> list[list[tuple[Entry, PreparedMarket]]]:
        """Price the market groups through the engine's batch client (:mod:`.engine_batch`).

        Each priced chunk is decoded on the client's thread as it arrives
        (``on_result``) and recorded on the event loop. Returns what is left
        for the runner's own path: the groups whose request cannot be built,
        the trades of every chunk the client reports failed (the own path
        prices them again, halving down to single trades and mapping the
        refusal codes as before) and the trades the batch deadline left unsent.
        """

        st = self._st
        target = self.deps.settings.engine_grpc_target
        if not target or st.cancel or st.lost:
            return groups
        t0 = time.monotonic()
        planned, leftover = self._client_plan(product, groups)
        stats.client_build_ms += (time.monotonic() - t0) * 1000.0
        if not planned:
            return leftover
        return leftover + await self._price_planned_with_client(product, planned, stats)

    async def _price_planned_with_client(
        self,
        product: BatchProduct,
        planned: list[_ClientGroup],
        stats: ProductStats,
        *,
        cap: int | None = None,
        packing: tuple[Any, int | None] | None = None,
    ) -> list[list[tuple[Entry, PreparedMarket]]]:
        """``price_batch`` over ``planned``; returns the trades left for the own path."""

        st = self._st
        target = self.deps.settings.engine_grpc_target
        leftover: list[list[tuple[Entry, PreparedMarket]]] = []
        if not target:  # pragma: no cover - the callers checked
            return [p.group for p in planned]
        hooks = _ClientHooks(
            asyncio.get_running_loop(),
            engine_batch.CODECS[product.kind],
            planned,
            lambda plan, start, end, results: self._client_priced(
                product, stats, plan, start, end=end, results=results
            ),
        )
        if cap is None:
            explicit = "batch_size" in st.config.model_fields_set
            cap = batch_size_for(
                product.kind, st.config.batch_size if explicit else DEFAULT_BATCH_SIZE
            )
        request_id = _request_id()
        try:
            module = engine_batch.load_module()
            pool, processes = (
                packing
                if packing is not None
                else engine_batch.packing(module, sum(len(p.trades) for p in planned))
            )
            lock = (
                self.deps.client_lock if engine_batch.serial_setting() else contextlib.nullcontext()
            )
            async with lock:
                if st.cancel or st.lost:
                    return leftover + [p.group for p in planned]
                result = await asyncio.to_thread(
                    module.price_batch,
                    engine_batch.channel(target),
                    [(p.method, p.request) for p in planned],
                    in_flight=self._client_in_flight(),
                    timeout=self.deps.settings.engine_timeout_s,
                    processes=processes,
                    # A request past the engine deadline is not split (the own
                    # path's rule: engine_timeout fails its trades as timed out).
                    max_splits=0,
                    max_trades={p.method: cap for p in planned},
                    deadline=self.deps.settings.engine_timeout_s,
                    start_method=engine_batch.start_method_setting(),
                    pool=pool,
                    metadata=(("x-request-id", request_id),) if request_id else None,
                    on_call=hooks.on_call,
                    on_result=hooks.on_result,
                    stop=self._stopped,
                )
        except Exception:
            # The chunks already priced are recorded (on_result); the rest goes
            # to the own path.
            _log.exception("orchestrator.runner.batch_client_failed", run_id=self.run_id)
            return leftover + [
                plan.group[s:e] for g, plan in enumerate(planned) for s, e in hooks.unpriced(g)
            ]
        self._client_stats(product, stats, len(planned), result, hooks)
        for g, start, end in hooks.undecoded:
            stats.client_failed += end - start
            leftover.append(planned[g].group[start:end])
        for plan, group_result in zip(planned, result.groups, strict=True):
            leftover.extend(self._client_failures(product, plan, group_result, stats))
        await self._maybe_flush()
        return leftover

    async def _price_own_pool(
        self,
        product: BatchProduct,
        groups: list[list[tuple[Entry, PreparedMarket]]],
        stats: ProductStats,
    ) -> None:
        """Experiment (``RUN_ENGINE_CLIENT=own_pool``): own requests, packed in a fork pool."""

        st = self._st
        codec = engine_batch.CODECS[product.kind]
        batches = self._plan_requests(product, groups, stats)
        built: list[tuple[list[tuple[Entry, PreparedMarket]], list[Any], EngineRpc, Any]] = []
        fallback: list[list[tuple[Entry, PreparedMarket]]] = []
        for batch in batches:
            market = batch[0][1]
            trades = [
                product.make_trade(cast("str", e.priced_id), e.name, e.request or {})
                for e, _m in batch
            ]
            try:
                rpc, request = codec.build(trades, market.resolved, market.shared_inputs)
            except Exception:
                fallback.append(batch)
                continue
            built.append((batch, trades, rpc, request))
        pool = pool_pack.pool_for([b[3] for b in built], sum(len(b[0]) for b in built))
        loop = asyncio.get_running_loop()
        limiter = self._limiter

        async def one(i: int) -> None:
            batch, trades, rpc, request = built[i]
            market = batch[0][1]
            if pool is not None:
                data, seconds = await loop.run_in_executor(pool, pool_pack.pack_index, i)
            else:
                data, seconds = pool_pack.pack_here(request)
            stats.pack_ms += seconds * 1000.0
            async with limiter.slot():
                if st.cancel or st.lost:
                    return
                LATENCY_KEY.set(
                    f"{product.kind}:{id(market) % 1_000_003}:{size_bucket(len(batch))}"
                )
                try:
                    response = await self.engine.call(rpc, data)
                    results = codec.decode(
                        response, trades, rpc, market.resolved, market.shared_inputs
                    )
                except Exception:
                    fallback.append(batch)
                    return
            for (entry, _m), res in zip(batch, results, strict=True):
                outcome = Outcome(
                    "priced", result=res.model_dump(mode="json"), batch_size=len(batch)
                )
                self._add(entry, outcome, product=product, result_model=res)
            await self._maybe_flush()

        try:
            await asyncio.gather(*(one(i) for i in range(len(built))))
        finally:
            if pool is not None:
                pool.shutdown(wait=False, cancel_futures=True)
        for batch in fallback:
            async with limiter.slot():
                if st.cancel or st.lost:
                    return
                await self._price_batch(product, batch, stats)

    # -- stored trade blocks (RUN_TRADE_BLOCKS=store) -----------------------------

    def _pick_stored(
        self,
        product: BatchProduct,
        groups: list[list[tuple[Entry, PreparedMarket]]],
        stats: ProductStats,
    ) -> list[Entry]:
        """Pick each stored entry's block for its market's context; returns the stale ones.

        A trade read from the table may hold blocks built on other market
        contexts (another as_of for a CDS, an index edited since): only the
        block of this market's context is used; without one the trade's body
        is loaded and its block built again.
        """

        stale: list[Entry] = []
        for group in groups:
            market = group[0][1]
            try:
                _rpc, _tpl, context = self._block_template(product, market, stats)
            except Exception:
                context = None
            for entry, _m in group:
                if entry.blocks is None:
                    continue
                hit = entry.blocks.get(context) if context is not None else None
                entry.blocks = None
                if hit is None:
                    stale.append(entry)
                else:
                    entry.block = hit
        stats.blocks_stale += len(stale)
        return stale

    async def _price_blocks(
        self,
        product: BatchProduct,
        groups: list[list[tuple[Entry, PreparedMarket]]],
        stats: ProductStats,
    ) -> None:
        """Own-path requests (same chunking) assembled from per-trade blocks."""

        st = self._st
        stats.blocks = trade_blocks.mode()
        stale = self._pick_stored(product, groups, stats)
        if stale:
            await self._ensure_full(product.kind, stale, stats)
        if self.run_kind == "sensitivity":
            self.sens_groups[product.kind].append(groups)
        batches = self._plan_requests(product, groups, stats)
        limiter = self._limiter
        if fb_blocks.send_mode() == "batch" and batches:
            batches = await self._price_blocks_with_client(product, batches, stats)

        async def one(batch: list[tuple[Entry, PreparedMarket]]) -> None:
            async with limiter.slot():
                if st.cancel or st.lost:
                    return
                LATENCY_KEY.set(
                    f"{product.kind}:{id(batch[0][1]) % 1_000_003}:{size_bucket(len(batch))}"
                )
                await self._price_block_batch(product, batch, stats)
                await self._maybe_flush()

        await asyncio.gather(*(one(b) for b in batches))
        self._schedule_block_write(product.kind, stats)

    async def _price_blocks_with_client(
        self,
        product: BatchProduct,
        batches: list[list[tuple[Entry, PreparedMarket]]],
        stats: ProductStats,
    ) -> list[list[tuple[Entry, PreparedMarket]]]:
        """``RUN_BLOCKS_SEND=batch``: the planned requests as ``BlockGroup`` s through the
        engine client's ``price_batch`` (assembled on its thread, no packing processes).

        Returns the batches left for the runner's own block path: a request
        that cannot be assembled, and every chunk the client reports failed
        (the own path splits it and maps the refusal codes).
        """

        if not self.deps.settings.engine_grpc_target:
            return batches
        planned: list[_ClientGroup] = []
        leftover: list[list[tuple[Entry, PreparedMarket]]] = []
        for batch in batches:
            market = batch[0][1]
            try:
                rpc, tpl, context = self._block_template(product, market, stats)
                blocks = self._blocks_for(product, batch, context, stats)
            except Exception:
                leftover.append(batch)
                continue
            decode_trades: list[Any] = (
                [
                    product.make_trade(cast("str", e.priced_id), e.name, e.request or {})
                    for e, _m in batch
                ]
                if product.kind == "fx_forwards"
                else list(batch)
            )
            planned.append(
                _ClientGroup(
                    batch, decode_trades, rpc, tpl.method, fb_blocks.block_group(tpl, blocks)
                )
            )
        if not planned:
            return leftover
        cap = max(len(p.group) for p in planned)
        return leftover + await self._price_planned_with_client(
            product, planned, stats, cap=cap, packing=(None, 0)
        )

    def _block_template(
        self, product: BatchProduct, market: PreparedMarket, stats: ProductStats
    ) -> tuple[EngineRpc, fb_blocks.Template, str]:
        """The market's request template (its market packed alone, built once per
        market: ``pack_market_block``) and context."""

        hit = self.block_templates.get(id(market))
        if hit is not None:
            return hit[1], hit[2], hit[3]
        started = time.perf_counter()
        codec = engine_batch.CODECS[product.kind]
        rpc, root = codec.build([], market.resolved, market.shared_inputs)
        tpl = fb_blocks.template(rpc, root, trade_blocks.TRADES_ATTR[product.kind])
        context = trade_blocks.context(product.kind, market.resolved, market.shared_inputs)
        self.block_templates[id(market)] = (market, rpc, tpl, context)
        stats.blocks_template_ms += (time.perf_counter() - started) * 1000.0
        return rpc, tpl, context

    def _blocks_for(
        self,
        product: BatchProduct,
        batch: list[tuple[Entry, PreparedMarket]],
        context: str,
        stats: ProductStats,
    ) -> list[fb_blocks.Block]:
        """The batch's blocks: stored ones, built ones of this task, the missing ones built."""

        started = time.perf_counter()
        keys: list[tuple[str, str]] = []
        found: list[fb_blocks.Block | None] = []
        from_store = 0
        for entry, _m in batch:
            key = (cast("str", entry.priced_id), context)
            keys.append(key)
            hit = self.block_cache.get(key)
            if hit is None and entry.block is not None:
                hit = entry.block
                from_store += 1
            found.append(hit)
        stats.blocks_lookup_ms += (time.perf_counter() - started) * 1000.0
        missing = [i for i, b in enumerate(found) if b is None]
        if missing:
            if any(batch[i][0].partial for i in missing):  # pragma: no cover - _ensure_full ran
                msg = "a trade without its body has no block"
                raise RuntimeError(msg)
            market = batch[0][1]
            codec = engine_batch.CODECS[product.kind]
            t0 = time.perf_counter()
            trades = [
                product.make_trade(
                    cast("str", batch[i][0].priced_id), batch[i][0].name, batch[i][0].request or {}
                )
                for i in missing
            ]
            _rpc, request = codec.build(trades, market.resolved, market.shared_inputs)
            objects = getattr(request, trade_blocks.TRADES_ATTR[product.kind])
            t1 = time.perf_counter()
            for i, obj in zip(missing, objects, strict=True):
                block = fb_blocks.pack_trade(obj)
                found[i] = block
                self.block_cache[keys[i]] = block
                if trade_blocks.enabled(product.kind) and self.store_blocks:
                    self.block_rows.append((batch[i][0], block, context))
            t2 = time.perf_counter()
            stats.blocks_translate_ms += (t1 - t0) * 1000.0
            stats.blocks_pack_ms += (t2 - t1) * 1000.0
            stats.blocks_built += len(missing)
        for i, entry_market in enumerate(batch):
            # Remember the stored ones too (a split batch finds them again).
            if found[i] is not None and keys[i] not in self.block_cache:
                self.block_cache[keys[i]] = cast("fb_blocks.Block", found[i])
            del entry_market
        stats.blocks_from_store += from_store
        stats.blocks_reused += len(batch) - len(missing)
        return [cast("fb_blocks.Block", b) for b in found]

    async def _own_fallback(
        self,
        product: BatchProduct,
        batch: list[tuple[Entry, PreparedMarket]],
        stats: ProductStats,
    ) -> None:
        """The own path for ``batch`` (its splitting, its error mapping, its codes)."""

        stats.blocks_fallback += len(batch)
        await self._ensure_full(product.kind, [e for e, _m in batch], stats)
        await self._price_batch(product, batch, stats)

    async def _price_block_batch(
        self,
        product: BatchProduct,
        batch: list[tuple[Entry, PreparedMarket]],
        stats: ProductStats,
    ) -> None:
        """One request from blocks; a refusal splits it as the own path does, and a
        single refused trade goes to the own path (its error mapping, its codes)."""

        market = batch[0][1]
        codec = engine_batch.CODECS[product.kind]
        try:
            rpc, tpl, context = self._block_template(product, market, stats)
            blocks = self._blocks_for(product, batch, context, stats)
            started = time.perf_counter()
            data = fb_blocks.assemble(tpl, blocks)
            stats.blocks_assemble_ms += (time.perf_counter() - started) * 1000.0
        except Exception:
            # A translation error: the own path splits and maps it.
            await self._own_fallback(product, batch, stats)
            return
        stats.request_bytes.append(len(data))
        attempt = 0
        while True:
            calls: list[float] = []
            token = CALL_LOG.set(calls)
            try:
                response = await self.engine.call(rpc, data)
                stats.response_bytes += len(response)
                started = time.perf_counter()
                decode_trades: Sequence[Any] = (
                    [
                        product.make_trade(cast("str", e.priced_id), e.name, e.request or {})
                        for e, _m in batch
                    ]
                    if product.kind == "fx_forwards"
                    else batch
                )
                results = codec.decode(
                    response, decode_trades, rpc, market.resolved, market.shared_inputs
                )
                stats.blocks_decode_ms += (time.perf_counter() - started) * 1000.0
                break
            except Exception as exc:
                status, error, splittable = classify(exc)
                if error["code"] == OVERLOADED and attempt < _BACKPRESSURE_TRIES:
                    attempt += 1
                    stats.backpressure += 1
                    if not await self._back_off(attempt):
                        return
                    continue
                if splittable and len(batch) > 1:
                    stats.splits += 1
                    mid = len(batch) // 2
                    await self._price_block_batch(product, batch[:mid], stats)
                    await self._price_block_batch(product, batch[mid:], stats)
                    return
                if splittable:
                    await self._own_fallback(product, batch, stats)
                    return
                for entry, _m in batch:
                    self._add(
                        entry,
                        Outcome(status, error=error, batch_size=len(batch)),
                        product=product,
                        exc=exc,
                    )
                return
            finally:
                CALL_LOG.reset(token)
        if len(calls) == 1:
            self.deps.costs.record(product.kind, len(batch), calls[0] * 1000.0)
            stats.request_ms.append(round(calls[0] * 1000.0, 2))
            stats.request_trades.append(len(batch))
        for (entry, _m), result in zip(batch, results, strict=True):
            self._add(
                entry,
                Outcome("priced", result=result.model_dump(mode="json"), batch_size=len(batch)),
                product=product,
                result_model=result,
            )

    # -- sensitivity runs ------------------------------------------------------------

    def _sens_stat(self, idx: int) -> dict[str, Any]:
        scen: dict[str, dict[str, Any]] = self.sens_stats["scenarios"]
        return scen.setdefault(str(idx), {"trades": 0, "failed_trades": 0, "methods": []})

    def _sens_record(
        self, idx: int, entry: Entry, npv: float | None, error: dict[str, Any] | None
    ) -> None:
        self.sens_units_counted += 1
        self.sens_units_pending += 1
        acc = self.sens_acc.get(entry.position.id)
        if acc is None:
            acc = self.sens_acc[entry.position.id] = {
                "entry": entry,
                "scenarios": [],
                "npvs": [],
                "deltas": [],
                "errors": {},
            }
        stat = self._sens_stat(idx)
        if npv is None:
            stat["failed_trades"] += 1
            err = error or {"code": "npv_missing", "message": "The engine returned no NPV."}
            acc["errors"][str(idx)] = {"code": err.get("code"), "message": err.get("message")}
            if not stat.get("code"):
                stat["code"] = err.get("code")
                stat["message"] = err.get("message")
            return
        stat["trades"] += 1
        q = entry.position.quantity
        acc["scenarios"].append(idx)
        acc["npvs"].append(npv)
        acc["deltas"].append(npv * q - self.base_npv[entry.position.id] * q)

    def _sens_patches(  # noqa: PLR0912 -- locate, then check
        self,
        product: BatchProduct,
        market: PreparedMarket,
        tpl: fb_blocks.Template,
        scenarios: list[dict[str, Any]],
        bump: float,
    ) -> dict[int, dict[str, float]]:
        """Per patchable scenario, the engine paths of its bumped values and the new numbers.

        One probe market with every non-linked bumped value of the market set
        to a distinct sentinel gives every value's engine path at once
        (:func:`~quantra_orchestrator.runs.fb_blocks.find_values`, proven by
        bytes against the template's market block); the first patched
        scenario is checked against a market built with its bumped value (any
        difference: the market's scenarios are all built again).
        """

        if tpl.market is None:
            return {}
        if not sens.patching_enabled():
            # RUN_SENSITIVITY_PATCH=0: every scenario builds its market again.
            return {}
        codec = engine_batch.CODECS[product.kind]
        resolved = market.resolved
        wanted: dict[str, tuple[str, int, str]] = {}
        for s in scenarios:
            for ref in sens.bumps_of(s):
                if ref.quote_id is None:
                    wanted[f"{s['curve_id']}:{ref.index}"] = (
                        str(s["curve_id"]),
                        ref.index,
                        ref.key,
                    )
        if not wanted:
            return {}
        sentinels = {k: 7777.0 + n * 0.0625 for n, k in enumerate(sorted(wanted))}
        try:
            probe = resolved
            by_curve: dict[str, dict[int, tuple[str, float]]] = defaultdict(dict)
            for k, (curve_id, index, key) in wanted.items():
                by_curve[curve_id][index] = (key, sentinels[k])
            for curve_id, moved in by_curve.items():
                probe = sens.bumped_market(probe, curve_id, moved)
            _rpc, probe_root = codec.build([], probe, market.shared_inputs)
            paths = fb_blocks.find_values(tpl, probe_root.pricing, sentinels)
        except Exception:
            paths = None
        if paths is None:
            self.sens_stats["markets_not_patchable"] = (
                int(self.sens_stats.get("markets_not_patchable") or 0) + 1
            )
            return {}
        out: dict[int, dict[str, float]] = {}
        for s in scenarios:
            refs = sens.bumps_of(s)
            if not refs or any(r.quote_id is not None for r in refs):
                continue
            values = sens.base_values(resolved, str(s["curve_id"]), refs)
            where = [paths.get(f"{s['curve_id']}:{r.index}") for r in refs]
            if values is None or any(w is None for w in where):
                continue
            out[int(s["scenario"])] = {
                cast("str", w): v + bump for w, v in zip(where, values, strict=True)
            }
        if out:
            first = min(out)
            scen = next(s for s in scenarios if int(s["scenario"]) == first)
            try:
                b_rpc, check_root = codec.build(
                    [], self._sens_bumped(resolved, scen, bump), market.shared_inputs
                )
                rebuilt = fb_blocks.template(
                    b_rpc, check_root, trade_blocks.TRADES_ATTR[product.kind]
                ).market
                same = (
                    rebuilt is not None
                    and rebuilt.data == fb_blocks.patch_market(tpl, out[first]).data
                )
            except Exception:
                same = False
            if not same:
                self.sens_stats["patch_check_failed"] = (
                    int(self.sens_stats.get("patch_check_failed") or 0) + 1
                )
                return {}
        return out

    def _sens_bumped(self, resolved: Any, scenario: Mapping[str, Any], bump: float) -> Any:  # noqa: ANN401
        """The market with the scenario's quotes moved by ``bump`` (built again)."""

        refs = sens.bumps_of(scenario)
        curve_id = str(scenario["curve_id"])
        values = sens.base_values(resolved, curve_id, refs)
        if values is None:
            msg = f"curve {curve_id}: a bumped point has no value in this market"
            raise ValueError(msg)
        return sens.bumped_market(
            resolved,
            curve_id,
            {r.index: (r.key, v + bump) for r, v in zip(refs, values, strict=True)},
        )

    def _scenario_npvs(
        self,
        product: BatchProduct,
        rpc: EngineRpc,
        response: bytes,
        pairs: list[tuple[Entry, PreparedMarket]],
        *,
        resolved: Any,  # noqa: ANN401 -- a resolved market
        shared: dict[str, Any],
        price_only: bool,
    ) -> list[float | None]:
        """A scenario response's NPVs in request order (the ``npvs`` vector of a
        ``price_only`` response, else each decoded result's ``npv``)."""

        if price_only:
            return list(fb_blocks.price_only_npvs(rpc, response, len(pairs)))
        decode_trades: Sequence[Any] = (
            [
                product.make_trade(cast("str", e.priced_id), e.name, e.request or {})
                for e, _m in pairs
            ]
            if product.kind == "fx_forwards"
            else pairs
        )
        results = engine_batch.CODECS[product.kind].decode(
            response, decode_trades, rpc, resolved, shared
        )
        out: list[float | None] = []
        for result in results:
            raw = result.get("npv") if isinstance(result, dict) else getattr(result, "npv", None)
            out.append(float(raw) if isinstance(raw, int | float) else None)
        return out

    async def _run_scenarios(  # noqa: PLR0912, PLR0915 -- one pass per market and scenario
        self, product: BatchProduct, stats: ProductStats
    ) -> None:
        """The sensitivity scenarios of this task's markets (after its base valuation)."""

        st = self._st
        spec = self.sens_spec or {}
        bump = float((spec.get("config") or {}).get("bump_bp") or 1.0) * sens.BP
        scenarios = [s for s in spec.get("scenarios") or [] if s.get("method") != "refused"]
        codec = engine_batch.CODECS[product.kind]
        attr = trade_blocks.TRADES_ATTR[product.kind]
        price_only = sens.price_only_enabled()
        ss = self.sens_stats
        ss["price_only"] = price_only
        limiter = self._limiter
        if self.run_id not in self.deps.sens_slots:
            if len(self.deps.sens_slots) >= 8:  # noqa: PLR2004 -- a few runs at a time
                self.deps.sens_slots.pop(next(iter(self.deps.sens_slots)))
            workers = usable_workers(limiter.capacity) or self._concurrency
            self.deps.sens_slots[self.run_id] = asyncio.Semaphore(max(1, workers))
        slots = self.deps.sens_slots[self.run_id]
        # Larger requests than a valuation's (one market, many trades); the
        # products' own caps (swaptions) still apply.
        cap = batch_size_for(product.kind, max(1, min(2000, int(spec.get("request_cap") or 2000))))
        sends: list[Any] = []

        async def send(  # noqa: PLR0912 -- retry, split, record
            idx: int,
            pairs: list[tuple[Entry, PreparedMarket]],
            blocks: list[fb_blocks.Block],
            rpc: EngineRpc,
            tpl: fb_blocks.Template,
            *,
            pricing: fb_blocks.Block | None,
            resolved: Any,  # noqa: ANN401
            shared: dict[str, Any],
        ) -> None:
            attempt = 0
            while True:
                async with slots:
                    if st.cancel or st.lost:
                        return
                    LATENCY_KEY.set(None)
                    t0 = time.perf_counter()
                    data = fb_blocks.assemble(tpl, blocks, market=pricing, price_only=price_only)
                    ss["ours_s"] += time.perf_counter() - t0
                    ss["request_bytes"] += len(data)
                    calls: list[float] = []
                    token = CALL_LOG.set(calls)
                    try:
                        response = await self.engine.call(rpc, data)
                        exc: BaseException | None = None
                    except Exception as err:
                        exc = err
                    finally:
                        CALL_LOG.reset(token)
                        ss["engine_s"] += sum(calls)
                if exc is None:
                    break
                status, error, splittable = classify(exc)
                del status
                if error["code"] == OVERLOADED and attempt < _BACKPRESSURE_TRIES:
                    attempt += 1
                    if not await self._back_off(attempt):
                        return
                    continue
                if splittable and len(pairs) > 1:
                    mid = len(pairs) // 2
                    await send(
                        idx,
                        pairs[:mid],
                        blocks[:mid],
                        rpc,
                        tpl,
                        pricing=pricing,
                        resolved=resolved,
                        shared=shared,
                    )
                    await send(
                        idx,
                        pairs[mid:],
                        blocks[mid:],
                        rpc,
                        tpl,
                        pricing=pricing,
                        resolved=resolved,
                        shared=shared,
                    )
                    return
                for entry, _m in pairs:
                    self._sens_record(idx, entry, None, error)
                return
            ss["response_bytes"] += len(response)
            t0 = time.perf_counter()
            try:
                npvs = self._scenario_npvs(
                    product,
                    rpc,
                    response,
                    pairs,
                    resolved=resolved,
                    shared=shared,
                    price_only=price_only,
                )
            except Exception as err:
                _s, error, _sp = classify(err)
                for entry, _m in pairs:
                    self._sens_record(idx, entry, None, error)
                return
            finally:
                ss["decode_s"] += time.perf_counter() - t0
            for (entry, _m), npv in zip(pairs, npvs, strict=True):
                self._sens_record(idx, entry, npv, None)

        for groups in self.sens_groups.pop(product.kind, []):
            for group in groups:
                if st.cancel or st.lost:
                    return
                market = group[0][1]
                priced = [(e, m) for e, m in group if e.position.id in self.base_npv]
                if not priced:
                    continue
                curve_ids = sens.market_curve_ids(market.resolved)
                here = [s for s in scenarios if str(s["curve_id"]) in curve_ids]
                if not curve_ids:
                    unsupported = ss.setdefault("unsupported", {})
                    unsupported[product.kind] = int(unsupported.get(product.kind) or 0) + len(
                        priced
                    )
                    continue
                if not here:
                    continue
                t_prep = time.perf_counter()
                rpc, tpl, context = self._block_template(product, market, stats)
                ok: list[tuple[Entry, PreparedMarket]] = []
                blocks: list[fb_blocks.Block] = []
                for pair in priced:
                    try:
                        (block,) = self._blocks_for(product, [pair], context, stats)
                    except Exception as err:
                        _s, error, _sp = classify(err)
                        for s in here:
                            self._sens_record(int(s["scenario"]), pair[0], None, error)
                        continue
                    ok.append(pair)
                    blocks.append(block)
                patches = self._sens_patches(product, market, tpl, here, bump)
                ss["prep_s"] += time.perf_counter() - t_prep
                if not ok:
                    continue
                # One request per scenario and market (at most ``cap`` trades): the
                # scenarios and the run's tasks already keep every engine worker busy,
                # and each request bootstraps the bumped curves once.
                n_chunks = max(1, -(-len(ok) // cap))
                size = -(-len(ok) // n_chunks)
                spans = [(i, min(len(ok), i + size)) for i in range(0, len(ok), size)]
                for s in here:
                    idx = int(s["scenario"])
                    stat = self._sens_stat(idx)
                    s_pricing: fb_blocks.Block | None
                    if idx in patches:
                        t0 = time.perf_counter()
                        s_pricing = fb_blocks.patch_market(tpl, patches[idx])
                        ss["ours_s"] += time.perf_counter() - t0
                        s_rpc, s_tpl, s_resolved = rpc, tpl, market.resolved
                        method = "patched"
                    else:
                        t0 = time.perf_counter()
                        try:
                            s_resolved = self._sens_bumped(market.resolved, s, bump)
                            s_rpc, s_root = codec.build([], s_resolved, market.shared_inputs)
                            s_tpl = fb_blocks.template(s_rpc, s_root, attr)
                        except Exception as err:
                            _s, error, _sp = classify(err)
                            for entry, _m in ok:
                                self._sens_record(idx, entry, None, error)
                            continue
                        finally:
                            ss["rebuild_s"] += time.perf_counter() - t0
                        s_pricing = None
                        method = "rebuilt"
                    if method not in stat["methods"]:
                        stat["methods"].append(method)
                    for a, b in spans:
                        sends.append(
                            send(
                                idx,
                                ok[a:b],
                                blocks[a:b],
                                s_rpc,
                                s_tpl,
                                pricing=s_pricing,
                                resolved=s_resolved,
                                shared=market.shared_inputs,
                            )
                        )
        # Several scenarios' requests in flight together (the limiter bounds them).
        await asyncio.gather(*sends)

    async def _write_sensitivities(self) -> None:
        if not self.sens_acc:
            return
        t0 = time.perf_counter()
        rows = []
        for pid, acc in self.sens_acc.items():
            entry: Entry = acc["entry"]
            p = entry.position
            rows.append(
                {
                    "run_id": self.run_id,
                    "position_id": pid,
                    "book_id": p.book_id,
                    "product_kind": p.product_kind,
                    "trade_id": p.trade_id,
                    "trade_name": entry.name,
                    "currency": self.base_ccy.get(pid) or entry.currency,
                    "scenarios": acc["scenarios"],
                    "npvs": acc["npvs"],
                    "deltas": acc["deltas"],
                    "errors": acc["errors"] or None,
                }
            )
        self.sens_acc = {}
        await store.write_sensitivities(self.deps.rw, rows)
        self.sens_stats["write_s"] += time.perf_counter() - t0

    # -- block-build runs ----------------------------------------------------------

    async def _build_kind(  # noqa: PLR0912 -- one loop per step
        self, product: BatchProduct, entries: list[Entry], stats: ProductStats
    ) -> None:
        """A ``block_build`` run: build (and write) the missing / stale blocks; no pricing."""

        stats.blocks = trade_blocks.mode()
        if stats.blocks != "store":
            return
        groups: dict[str, list[Entry]] = defaultdict(list)
        for entry in entries:
            groups[entry.mkey or market_key(product.kind, entry.request or {})].append(entry)
        stats.markets += len(groups)
        ready_groups: list[list[tuple[Entry, PreparedMarket]]] = []
        for same_key in groups.values():
            if self._st.cancel or self._st.lost:
                return
            t_prep = time.monotonic()
            prepared = await self._markets(product, same_key)
            stats.prepare_ms += (time.monotonic() - t_prep) * 1000.0
            by_market: dict[int, list[tuple[Entry, PreparedMarket]]] = defaultdict(list)
            for entry, market, exc in prepared:
                if market is None:
                    _s, error, _sp = classify(cast("BaseException", exc))
                    self._build_failed(entry, error, stats)
                else:
                    by_market[id(market)].append((entry, market))
            ready_groups.extend(g for g in by_market.values() if g)
        stale = self._pick_stored(product, ready_groups, stats)
        if stale:
            await self._ensure_full(product.kind, stale, stats)
        for group in ready_groups:
            if self._st.cancel or self._st.lost:
                break
            todo = [pair for pair in group if pair[0].block is None]
            stats.blocks_from_store += len(group) - len(todo)
            if not todo:
                continue
            _rpc, _tpl, context = self._block_template(product, group[0][1], stats)
            for i in range(0, len(todo), DEFAULT_BATCH_SIZE):
                chunk = todo[i : i + DEFAULT_BATCH_SIZE]
                try:
                    self._blocks_for(product, chunk, context, stats)
                except Exception:
                    for pair in chunk:
                        try:
                            self._blocks_for(product, [pair], context, stats)
                        except Exception as err:
                            _s, error, _sp = classify(err)
                            self._build_failed(pair[0], error, stats)
            self._schedule_block_write(product.kind, stats)
        await self._drain_block_writes()
        await store.add_progress_done(self.deps.rw, self.run_id, len(entries))

    def _build_failed(self, entry: Entry, error: dict[str, Any], stats: ProductStats) -> None:
        """A ``block_build`` run: a trade whose block cannot be built (kept with its reason)."""

        stats.blocks_build_failed += 1
        code = str(error.get("code") or "block_build_failed")
        reason = stats.blocks_failures.setdefault(
            code, {"count": 0, "message": str(error.get("message") or "")[:300], "trades": []}
        )
        reason["count"] += 1
        if len(reason["trades"]) < _MAX_FAILED_IDS:
            reason["trades"].append(entry.position.trade_id)

    # -- stored blocks: read / write (``app.trade_blocks``) ----------------------------

    def _schedule_block_write(self, kind: str, stats: ProductStats) -> None:
        """Write the blocks built so far in the background (off the pricing path)."""

        if not self.block_rows:
            return
        rows, self.block_rows = self.block_rows, []
        self.block_writes.append(asyncio.create_task(self._store_blocks(kind, rows, stats)))

    async def _drain_block_writes(self) -> None:
        writes, self.block_writes = self.block_writes, []
        if writes:
            await asyncio.gather(*writes, return_exceptions=True)

    async def _store_blocks(
        self, kind: str, rows: list[tuple[Entry, fb_blocks.Block, str]], stats: ProductStats
    ) -> None:
        """Insert the blocks built by this task and prune the trades' superseded rows.

        Write-through, safe with several runners: a row's key includes the
        trade version, so an existing row with the same key has the same
        bytes (``ON CONFLICT DO NOTHING``); rows of an older trade version or
        another schema key are deleted (``SKIP LOCKED``: never waits on a row
        another runner is deleting). A lock wait past 2 s abandons the write
        (logged; the next run builds those blocks again).
        """

        started = time.perf_counter()
        st = self._st
        params: list[dict[str, Any]] = []
        seen: set[tuple[str, str]] = set()
        for e, block, context in rows:
            if e.record_at is None or e.priced_at is None or e.priced_id is None:
                continue
            key = trade_blocks.block_key(context, e.priced_id, e.record_at, e.priced_at)
            if (e.position.trade_id, key) in seen:
                continue
            seen.add((e.position.trade_id, key))
            params.append(
                {
                    "owner": st.owner,
                    "trade_id": e.position.trade_id,
                    "key": key,
                    "kind": kind,
                    "priced_id": e.priced_id,
                    "record_at": e.record_at,
                    "priced_at": e.priced_at,
                    "schema": trade_blocks.SCHEMA_KEY,
                    "context": context,
                    "mkey": e.mkey or trade_blocks.group_key(market_key(kind, e.request or {})),
                    "name": e.name,
                    "currency": e.currency,
                    "routing": json.dumps(trade_blocks.routing_body(kind, e.request)),
                    "block": block.data,
                    "table_off": block.table_offset,
                }
            )
        if not params:
            return
        insert = text(
            "INSERT INTO app.trade_blocks (owner_uid, trade_id, block_key, product_kind, "
            "priced_id, record_updated_at, priced_updated_at, schema_key, context_key, "
            "market_key, name, currency, routing, block, table_off) VALUES (:owner, "
            "CAST(:trade_id AS uuid), :key, :kind, CAST(:priced_id AS uuid), :record_at, "
            ":priced_at, :schema, :context, :mkey, :name, :currency, CAST(:routing AS jsonb), "
            ":block, :table_off) ON CONFLICT (owner_uid, trade_id, block_key) DO NOTHING"
        )
        prune = text(
            "DELETE FROM app.trade_blocks WHERE ctid IN (SELECT t.ctid FROM app.trade_blocks "
            "AS t JOIN unnest(CAST(:ids AS uuid[]), CAST(:rat AS timestamptz[]), "
            "CAST(:pat AS timestamptz[])) AS n(id, rat, pat) ON t.trade_id = n.id "
            "WHERE t.owner_uid = :owner AND (t.schema_key <> :schema "
            "OR t.record_updated_at <> n.rat OR t.priced_updated_at <> n.pat) "
            "FOR UPDATE OF t SKIP LOCKED)"
        )
        try:
            async with self.deps.rw.begin() as conn:
                await conn.execute(text("SET LOCAL lock_timeout = '2s'"))
                for i in range(0, len(params), 2000):
                    chunk = params[i : i + 2000]
                    await conn.execute(insert, chunk)
                    latest = {p["trade_id"]: p for p in chunk}
                    await conn.execute(
                        prune,
                        {
                            "owner": st.owner,
                            "schema": trade_blocks.SCHEMA_KEY,
                            "ids": list(latest),
                            "rat": [p["record_at"] for p in latest.values()],
                            "pat": [p["priced_at"] for p in latest.values()],
                        },
                    )
            stats.blocks_written += len(params)
        except Exception:
            stats.blocks_write_errors += len(params)
            _log.warning(
                "orchestrator.runner.trade_blocks_write_failed",
                run_id=self.run_id,
                kind=kind,
                rows=len(params),
                exc_info=True,
            )
        finally:
            stats.blocks_store_ms += (time.perf_counter() - started) * 1000.0

    async def _load_stored(
        self, kind: str, positions: list[Position], stats: ProductStats
    ) -> tuple[list[Entry], list[Position]]:
        """``(entries with a current stored block, positions to load as usual)``.

        One query per chunk: the blocks, the routing data, the versions;
        joined on the live trade rows with the same ``updated_at`` (an amended
        or deleted trade's blocks do not come back). The trade's body is not
        read.
        """

        started = time.perf_counter()
        ids = sorted({p.trade_id for p in positions})
        found: dict[str, list[dict[str, Any]]] = defaultdict(list)
        async with self.deps.ro.connect() as conn:
            for i in range(0, len(ids), _ROW_CHUNK):
                rows = (
                    (
                        await conn.execute(
                            text(
                                "SELECT b.trade_id::text AS trade_id, "  # noqa: S608
                                "b.priced_id::text AS priced_id, b.record_updated_at, "
                                "b.priced_updated_at, b.context_key, b.market_key, b.name, "
                                "b.currency, b.routing, b.block, b.table_off "
                                "FROM app.trade_blocks AS b "
                                f"JOIN app.{kind} AS r ON r.id = b.trade_id "
                                "AND r.owner_uid = b.owner_uid "
                                "AND r.updated_at = b.record_updated_at AND r.deleted_at IS NULL "
                                f"JOIN app.{kind} AS p ON p.id = b.priced_id "
                                "AND p.owner_uid = b.owner_uid "
                                "AND p.updated_at = b.priced_updated_at AND p.deleted_at IS NULL "
                                "WHERE b.owner_uid = :owner AND b.schema_key = :schema "
                                "AND b.product_kind = :kind "
                                "AND b.trade_id = ANY(CAST(:ids AS uuid[]))"
                            ),
                            {
                                "owner": self._st.owner,
                                "schema": trade_blocks.SCHEMA_KEY,
                                "kind": kind,
                                "ids": ids[i : i + _ROW_CHUNK],
                            },
                        )
                    )
                    .mappings()
                    .all()
                )
                for r in rows:
                    found[str(r["trade_id"])].append(dict(r))
        stats.blocks_db_read_ms += (time.perf_counter() - started) * 1000.0
        entries: list[Entry] = []
        rest: list[Position] = []
        for p in positions:
            hits = found.get(p.trade_id)
            if not hits:
                rest.append(p)
                continue
            row = hits[0]
            routing = row["routing"]
            entries.append(
                Entry(
                    position=p,
                    priced_id=row["priced_id"],
                    name=row["name"],
                    currency=row["currency"],
                    request=routing if isinstance(routing, dict) else json.loads(routing),
                    blocks={
                        str(h["context_key"]): fb_blocks.block_of(h["block"], h["table_off"])
                        for h in hits
                    },
                    mkey=row["market_key"],
                    partial=True,
                    record_at=row["record_updated_at"],
                    priced_at=row["priced_updated_at"],
                )
            )
        stats.blocks_stored_hits += len(entries)
        return entries, rest

    async def _ensure_full(self, kind: str, entries: list[Entry], stats: ProductStats) -> None:
        """Load the saved bodies of entries that came from the block table.

        The priced row's ``updated_at`` is read with the body (a block built
        from it is stored under that version).
        """

        partial = [e for e in entries if e.partial]
        if not partial:
            return
        stats.blocks_body_loads += len(partial)
        ids = sorted({cast("str", e.priced_id) for e in partial})
        bodies: dict[str, Any] = {}
        versions: dict[str, Any] = {}
        async with self.deps.ro.connect() as conn:
            for i in range(0, len(ids), _ROW_CHUNK):
                rows = await conn.execute(
                    text(
                        "SELECT id::text AS id, updated_at"  # noqa: S608
                        + _REQUEST_SQL.get(kind, ", request")
                        + f" FROM app.{kind} WHERE owner_uid = :owner "
                        "AND id = ANY(CAST(:ids AS uuid[]))"
                    ),
                    {"owner": self._st.owner, "ids": ids[i : i + _ROW_CHUNK]},
                )
                for r in rows:
                    bodies[str(r.id)] = r.request
                    versions[str(r.id)] = r.updated_at
        for entry in partial:
            body = bodies.get(cast("str", entry.priced_id))
            entry.request = body if isinstance(body, dict) else {}
            entry.priced_at = versions.get(cast("str", entry.priced_id))
            entry.partial = False

    def _stopped(self) -> bool:
        """The run was cancelled or this runner lost it (the batch client's ``stop``)."""

        st = self._st
        return bool(st.cancel or st.lost)

    def _client_in_flight(self) -> int:
        """Requests the batch client keeps in flight: the engine's workers.

        Not the run limiter's current limit: the limiter learns from the own
        path's per-request latencies (its first window probes at a low limit),
        which the client's calls do not feed; the module itself resends a
        request the engine refuses as full.
        """

        limiter = self._limiter
        return usable_workers(limiter.capacity) or limiter.initial

    def _client_plan(
        self, product: BatchProduct, groups: list[list[tuple[Entry, PreparedMarket]]]
    ) -> tuple[list[_ClientGroup], list[list[tuple[Entry, PreparedMarket]]]]:
        """Build each group's request with the product's builder; ``(planned, leftover)``."""

        codec = engine_batch.CODECS[product.kind]
        planned: list[_ClientGroup] = []
        leftover: list[list[tuple[Entry, PreparedMarket]]] = []
        for group in groups:
            market = group[0][1]
            trades = [
                product.make_trade(cast("str", e.priced_id), e.name, e.request or {})
                for e, _m in group
            ]
            try:
                rpc, request = codec.build(trades, market.resolved, market.shared_inputs)
            except Exception:
                leftover.append(group)
                continue
            method = engine_batch.METHOD_KEYS.get(rpc)
            if method is None:
                leftover.append(group)
                continue
            planned.append(_ClientGroup(group, trades, rpc, method, request))
        return planned, leftover

    def _client_stats(
        self,
        product: BatchProduct,
        stats: ProductStats,
        groups: int,
        result: Any,  # noqa: ANN401 -- the module's BatchResult
        hooks: _ClientHooks,
    ) -> None:
        """Fold one client batch into the task's stats, cost model and limiter."""

        stats.client = "price_batch"
        stats.client_groups += groups
        stats.client_calls += int(result.calls)
        stats.client_retries += int(result.retries)
        stats.client_splits += int(result.splits)
        stats.client_wall_ms += float(result.wall_seconds) * 1000.0
        stats.client_pack_ms += float(result.pack_seconds) * 1000.0
        stats.client_decode_ms += hooks.decode_s * 1000.0
        overloads = 0
        for trades, seconds, error in hooks.calls:
            stats.client_request_ms.append(round(seconds * 1000.0, 2))
            self.engine.calls += 1
            self.engine.wait_s += seconds
            if error is None:
                if self.deps.costs is not None:
                    self.deps.costs.record(product.kind, trades, seconds * 1000.0)
                stats.request_ms.append(round(seconds * 1000.0, 2))
                stats.request_trades.append(trades)
            elif engine_batch.is_overload(error):
                overloads += 1
        stats.backpressure += overloads
        if overloads:
            self._limiter.overloaded(OVERLOADED)
        for warning in getattr(result, "warnings", None) or ():
            _log.warning(
                "orchestrator.runner.batch_client_warning", run_id=self.run_id, text=warning
            )

    def _client_priced(
        self,
        product: BatchProduct,
        stats: ProductStats,
        plan: _ClientGroup,
        start: int,
        *,
        end: int,
        results: Sequence[Any],
    ) -> None:
        """Record one chunk the client priced (on the event loop, as chunks arrive)."""

        if len(results) != end - start:  # the decoders check it; never record a shifted row
            return
        stats.client_trades += end - start
        for (entry, _m), res in zip(plan.group[start:end], results, strict=True):
            outcome = Outcome("priced", result=res.model_dump(mode="json"), batch_size=end - start)
            self._add(entry, outcome, product=product, result_model=res)

    def _client_failures(
        self,
        product: BatchProduct,
        plan: _ClientGroup,
        group_result: Any,  # noqa: ANN401 -- the module's GroupResult
        stats: ProductStats,
    ) -> list[list[tuple[Entry, PreparedMarket]]]:
        """One group's failed chunks: timed out, left unpriced (cancel) or for the own path."""

        leftover: list[list[tuple[Entry, PreparedMarket]]] = []
        st = self._st
        for start, end, error in group_result.failures:
            if st.cancel or st.lost or engine_batch.is_cancelled(error):
                continue  # left unpriced, as the own path leaves a cancelled run's batches
            if engine_batch.is_deadline(error):
                # The own path does not split or resend a timed-out request.
                exc = EngineTimeoutError(f"engine RPC failed: DEADLINE_EXCEEDED ({error})")
                status, err, _split = classify(exc)
                for entry, _m in plan.group[start:end]:
                    self._add(
                        entry,
                        Outcome(status, error=err, batch_size=end - start),
                        product=product,
                        exc=exc,
                    )
                continue
            # A refused or failed chunk, or trades the batch deadline left unsent.
            stats.client_failed += end - start
            leftover.append(plan.group[start:end])
        return leftover

    def _plan_requests(
        self,
        product: BatchProduct,
        groups: list[list[tuple[Entry, PreparedMarket]]],
        stats: ProductStats,
    ) -> list[list[tuple[Entry, PreparedMarket]]]:
        """Cut the task's market groups into engine requests (:mod:`.chunking`), largest first."""

        st = self._st
        explicit = "batch_size" in st.config.model_fields_set
        cap = batch_size_for(product.kind, st.config.batch_size if explicit else DEFAULT_BATCH_SIZE)
        workers = usable_workers(self._limiter.capacity)
        # An explicit batch_size keeps requests of that size (the pre-0.11.1 rule).
        strategy = self.deps.chunking if workers and not explicit else "fixed"
        stats.chunking = strategy
        stats.workers = workers
        if strategy == "fixed":
            flat = [pair for g in groups for pair in g]
            batches = [flat[i : i + cap] for i in range(0, len(flat), cap)]
        else:
            per_request_ms, per_trade_ms = self.deps.costs.costs(product.kind)
            stats.cost_request_ms = round(per_request_ms, 3)
            stats.cost_trade_ms = round(per_trade_ms, 4)
            plans = plan_group_sizes(
                [len(g) for g in groups],
                strategy=strategy,
                workers=workers,
                cap=cap,
                costs=(per_request_ms, per_trade_ms),
            )
            batches = []
            for group, sizes in zip(groups, plans, strict=True):
                start = 0
                for size in sizes:
                    batches.append(group[start : start + size])
                    start += size
            # Largest first: the long requests start while the short ones fill in.
            batches.sort(key=len, reverse=True)
        stats.batches += len(batches)
        stats.groups += len(groups)
        return batches

    async def _back_off(self, attempt: int) -> bool:
        """Sleep before sending a refused request again; ``False``: the run stopped.

        Also re-reads the engine's capacity (when it reports one) and keeps the
        limit at or below its workers.
        """

        st = self._st
        if st.cancel or st.lost:
            return False
        delay = min(_BACKPRESSURE_CAP_S, _BACKPRESSURE_BASE_S * 2 ** (attempt - 1))
        refresh = asyncio.create_task(engine_capacity(self.deps.settings.engine_http_url))
        await asyncio.sleep(delay * random.uniform(0.5, 1.5))  # noqa: S311 -- jitter
        capacity = await refresh
        if capacity is not None:
            self._limiter.clamp(usable_workers(capacity), reason="capacity (back-off)")
        return not (st.cancel or st.lost)

    async def _calendar(self, calendar: int) -> tuple[date, date, frozenset[date]] | None:
        """Business days of ``calendar`` around the run's date (cached per run)."""

        st = self._st
        cache = self.deps.calendars
        key = (calendar, st.as_of)
        if key not in cache:
            try:
                cache[key] = await fixings.business_days(self.engine, calendar, st.as_of)
            except Exception:
                _log.warning("orchestrator.runner.calendar_failed", calendar=calendar)
                cache[key] = None
        return cache[key]

    async def _preflight_fixings(
        self,
        product: BatchProduct,
        ready: list[tuple[Entry, PreparedMarket]],
        stats: ProductStats,
    ) -> list[tuple[Entry, PreparedMarket]]:
        """Refuse up front the trades whose needed fixing is not published yet.

        See :mod:`quantra_orchestrator.runs.fixings`. Per market, one flagged
        trade is priced alone first: refused with ``missing_required_fixing``
        confirms the pre-flight for the market's other flagged trades;
        anything else overrules it (they go to the batches as usual).
        """

        st = self._st
        facts: dict[int, fixings.IndexFacts | None] = {}
        flagged: dict[int, list[tuple[Entry, PreparedMarket, fixings.IndexFacts, date]]] = (
            defaultdict(list)
        )
        keep: list[tuple[Entry, PreparedMarket]] = []
        for entry, market in ready:
            key = id(market)
            if key not in facts:
                index = getattr(market.resolved, "index", None)
                try:
                    facts[key] = (
                        fixings.index_facts(translate_index(index)) if index is not None else None
                    )
                except Exception:
                    facts[key] = None
            fact = facts[key]
            calendar = await self._calendar(fact.calendar) if fact is not None else None
            needed = (
                fixings.required_fixing(product.kind, entry.request, fact, st.as_of, calendar)
                if fact is not None and calendar is not None
                else None
            )
            if fact is not None and fixings.missing_after_last(fact, needed):
                assert needed is not None  # nosec B101 -- missing_after_last checked it
                flagged[key].append((entry, market, fact, needed))
            else:
                keep.append((entry, market))
        for group in flagged.values():
            probe_entry, probe_market, _fact, _needed = group[0]
            stats.preflight_probes += 1
            code = await self._probe(product, probe_entry, probe_market, stats)
            if code != "missing_required_fixing":
                stats.preflight_overruled += len(group) - 1
                keep.extend((e, m) for e, m, _f, _n in group[1:])
                continue
            for entry, _m, fact, needed in group[1:]:
                stats.preflight_refused += 1
                self._add(
                    entry,
                    Outcome(
                        "refused",
                        error=fixings.preflight_error(product.kind, fact, needed),
                        batch_size=0,
                    ),
                    product=product,
                )
        await self._maybe_flush()
        return keep

    async def _probe(
        self, product: BatchProduct, entry: Entry, market: PreparedMarket, stats: ProductStats
    ) -> str:
        """Price one trade alone; returns ``priced`` or the refusal's error code."""

        if entry.partial:
            await self._ensure_full(product.kind, [entry], stats)

        item = BundleItem(
            product.make_trade(cast("str", entry.priced_id), entry.name, entry.request or {}),
            market.resolved,
        )
        try:
            (result,) = await product.price(self.engine, [item], market.shared_inputs)
        except Exception as exc:
            status, error, _split = classify(exc)
            self._add(entry, Outcome(status, error=error, batch_size=1), product=product, exc=exc)
            return str(error["code"])
        stats.batches += 1
        self._add(
            entry,
            Outcome("priced", result=result.model_dump(mode="json"), batch_size=1),
            product=product,
            result_model=result,
        )
        return "priced"

    async def _price_batch(
        self,
        product: BatchProduct,
        batch: list[tuple[Entry, PreparedMarket]],
        stats: ProductStats,
    ) -> None:
        """Price one batch; on a refusal split it in halves (down to single trades)."""

        shared = batch[0][1].shared_inputs
        items = [
            BundleItem(
                product.make_trade(cast("str", e.priced_id), e.name, e.request or {}),
                m.resolved,
            )
            for e, m in batch
        ]
        attempt = 0
        while True:
            calls: list[float] = []
            token = CALL_LOG.set(calls)
            try:
                results = await product.price(self.engine, items, shared)
                break
            except Exception as exc:
                status, error, splittable = classify(exc)
                if error["code"] == OVERLOADED and attempt < _BACKPRESSURE_TRIES:
                    # Every worker busy: back-pressure, not a failure of the trades.
                    attempt += 1
                    stats.backpressure += 1
                    if not await self._back_off(attempt):
                        return
                    continue
                if splittable and len(batch) > 1:
                    stats.splits += 1
                    mid = len(batch) // 2
                    await self._price_batch(product, batch[:mid], stats)
                    await self._price_batch(product, batch[mid:], stats)
                    return
                for entry, _m in batch:
                    self._add(
                        entry,
                        Outcome(status, error=error, batch_size=len(batch)),
                        product=product,
                        exc=exc,
                    )
                return
            finally:
                CALL_LOG.reset(token)
        if len(calls) == 1:
            self.deps.costs.record(product.kind, len(batch), calls[0] * 1000.0)
            stats.request_ms.append(round(calls[0] * 1000.0, 2))
            stats.request_trades.append(len(batch))
        for (entry, _m), result in zip(batch, results, strict=True):
            self._add(
                entry,
                Outcome("priced", result=result.model_dump(mode="json"), batch_size=len(batch)),
                product=product,
                result_model=result,
            )

    # -- results ---------------------------------------------------------------

    def _kept_base(self, position_id: str, outcome: Outcome) -> bool:
        """True for a position of a re-queued sensitivity task whose base result is
        already stored: that one is kept (no second result or history row) and the
        scenarios read its NPV."""

        kept = self.sens_redo.get(position_id)
        if kept is None:
            return False
        if outcome.status == "priced":
            self.base_npv[position_id], self.base_ccy[position_id] = kept
        return True

    def _add(
        self,
        entry: Entry,
        outcome: Outcome,
        *,
        product: BatchProduct | None = None,
        result_model: Any = None,  # noqa: ANN401 -- a product result model
        exc: BaseException | None = None,
    ) -> None:
        st = self._st
        p = entry.position
        if self._kept_base(p.id, outcome):
            return
        if self.run_kind == "block_build":
            # A build writes no result row: a trade it cannot load is a build failure.
            stats = st.stats.get(p.product_kind)
            if stats is not None and outcome.error is not None:
                self._build_failed(entry, outcome.error, stats)
            return
        npv: float | None = None
        measures: dict[str, Any] = {}
        flows: dict[str, Any] | None = None
        if outcome.result is not None:
            npv, measures, flows = split_result(
                outcome.result,
                include_flows=st.config.include_flows and st.cash_window is None,
            )
            if st.cash_window is not None:
                cash, count = cash_in_window(
                    p.product_kind,
                    outcome.result,
                    entry.request,
                    after=st.cash_window[0],
                    until=st.cash_window[1],
                )
                measures["cash"] = cash
                measures["cash_flows"] = count
        if outcome.status == "priced" and npv is None:
            outcome = Outcome(
                "failed",
                error={"code": "npv_missing", "message": "The engine returned no NPV."},
                batch_size=outcome.batch_size,
            )
        currency = result_currency(outcome.result) or entry.currency
        position_npv = npv * p.quantity if npv is not None else None
        reporting, rate, missing = convert(position_npv, currency, st.book_currency, st.fx)
        history_id = outcome.history_id
        if product is not None and entry.priced_id is not None:
            history_id = str(uuid.uuid4())
            request = product.request_model(
                entry.priced_id, st.as_of, st.snapshot_id, st.config.include_flows
            ).model_dump(mode="json")
            if result_model is not None:
                response = result_model.model_dump(mode="json")
                if st.cash_window is not None:
                    # A P&L cash pass keeps the cash sum, not every flow.
                    response = {k: v for k, v in response.items() if "flow" not in k}
                    response["cash_window"] = [d.isoformat() for d in st.cash_window]
                    response["cash"] = measures.get("cash")
            elif exc is not None:
                mapped = exc if isinstance(exc, HTTPException) else map_engine_client_error(exc)
                response = failure_envelope(mapped)
            else:
                response = {"error": outcome.error or {}}
            st.pending_history.append(
                {
                    "id": history_id,
                    "owner_uid": st.owner,
                    "product_kind": product.kind,
                    "product_id": entry.priced_id,
                    "as_of": st.as_of.isoformat(),
                    "request": request,
                    "response": response,
                    "market_snapshot_id": st.snapshot_id,
                    "run_id": st.run_id,
                }
            )
        st.pending_results.append(
            {
                "run_id": st.run_id,
                "position_id": p.id,
                "seq": p.seq,
                "book_id": p.book_id,
                "product_kind": p.product_kind,
                "trade_id": p.trade_id,
                "priced_trade_id": entry.priced_id,
                "trade_name": entry.name,
                "quantity": p.quantity,
                "status": outcome.status,
                "npv": npv if outcome.status == "priced" else None,
                "currency": currency,
                "position_npv": position_npv if outcome.status == "priced" else None,
                "npv_reporting": reporting if outcome.status == "priced" else None,
                "reporting_currency": st.book_currency,
                "fx_rate": rate if outcome.status == "priced" else None,
                "fx_missing": bool(missing) and outcome.status == "priced",
                "measures": measures,
                "flows": flows,
                "pricing_history_id": history_id,
                "error": outcome.error,
                "batch_size": outcome.batch_size,
            }
        )
        if self.run_kind == "sensitivity" and outcome.status == "priced" and npv is not None:
            self.base_npv[p.id] = npv
            self.base_ccy[p.id] = currency
        st.progress[outcome.status] = st.progress.get(outcome.status, 0) + 1
        st.progress["done"] += 1

    async def _maybe_flush(self) -> None:
        """Wake the writer when a chunk is ready (never blocks the pricing tasks)."""

        if len(self._st.pending_results) >= self.deps.flush_every:
            self.flush_wanted.set()

    async def _writer(self) -> None:
        """Background writer: results + history rows in chunks, then the run's progress."""

        while not self.writer_stop:
            with contextlib.suppress(TimeoutError):
                await asyncio.wait_for(self.flush_wanted.wait(), timeout=1.0)
            self.flush_wanted.clear()
            if self.writer_stop:
                return
            try:
                await self._flush()
            except Exception:
                _log.exception("orchestrator.runner.write_failed", run_id=self.run_id)

    def _scenario_count(self) -> int:
        spec = self.sens_spec or {}
        return sum(1 for s in spec.get("scenarios") or [] if s.get("method") != "refused")

    async def _flush_scenarios(self) -> None:
        """Write the scenario passes done since the last write (sensitivity runs)."""

        count, self.sens_units_pending = self.sens_units_pending, 0
        if not count:
            return
        try:
            await store.add_scenario_done(self.deps.rw, self.run_id, count)
        except BaseException:
            self.sens_units_pending += count
            raise

    async def _flush(self) -> None:
        async with self.flush_lock:
            st = self._st
            if not st.pending_results and not st.pending_history:
                await self._flush_scenarios()
                return
            results, st.pending_results = st.pending_results, []
            history, st.pending_history = st.pending_history, []
            started = time.monotonic()
            try:
                await store.write_batch(self.deps.rw, results=results, history=history)
            except BaseException:
                # Put them back for the next attempt (the final flush raises).
                st.pending_results[:0] = results
                st.pending_history[:0] = history
                raise
            await store.refresh_progress(self.deps.rw, self.run_id)
            await self._flush_scenarios()
            self.write_s += time.monotonic() - started

    # -- life cycle ------------------------------------------------------------

    async def _heartbeat(self) -> None:
        while True:
            await asyncio.sleep(self.deps.heartbeat_s)
            try:
                flag = await store.task_heartbeat(self.deps.rw, self.task_id, self.deps.runner_id)
            except Exception:
                _log.warning("orchestrator.runner.heartbeat_failed", run_id=self.run_id)
                continue
            if flag is None:
                self._st.lost = True
                return
            if flag:
                self._st.cancel = True

    async def _finish(
        self, status: str, started: float, *, error: dict[str, Any] | None = None
    ) -> None:
        wall_ms = (time.monotonic() - started) * 1000.0
        stats: dict[str, Any] = {
            "path": None,
            "wall_ms": round(wall_ms, 1),
            "engine_requests": self.engine.calls,
            "engine_ms": round(self.engine.wait_s * 1000.0, 1),
            "write_ms": round(self.write_s * 1000.0, 1),
            "runner": self.deps.runner_id,
            "runner_max_rss_mb": round(
                resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024.0, 1
            ),
        }
        if self.limiter is not None:
            self.limiter.close()
            stats["concurrency"] = {
                **self.limiter.summary(),
                "started_at": self.limiter_started,
                "finished_at": time.time(),
            }
        st = self.state
        if self.run_kind == "sensitivity":
            stats["sensitivity"] = {
                k: (round(v, 3) if isinstance(v, float) else v) for k, v in self.sens_stats.items()
            }
        if st is not None:
            for s_ in st.stats.values():
                stats.update(
                    {
                        "path": s_.path,
                        "trades": s_.trades,
                        "markets": s_.markets,
                        "batches": s_.batches,
                        "splits": s_.splits,
                        "preflight_refused": s_.preflight_refused,
                        "preflight_probes": s_.preflight_probes,
                        "preflight_overruled": s_.preflight_overruled,
                        "backpressure": s_.backpressure,
                        "groups": s_.groups,
                        "chunking": s_.chunking,
                        "workers": s_.workers,
                        "cost_request_ms": s_.cost_request_ms,
                        "cost_trade_ms": s_.cost_trade_ms,
                        "requests": _request_summary(s_.request_trades, s_.request_ms),
                        "phases_ms": {
                            "load": round(s_.load_ms, 1),
                            "prepare": round(s_.prepare_ms, 1),
                            "preflight": round(s_.preflight_ms, 1),
                            "pack": round(s_.pack_ms, 1),
                            "engine_phase": round(s_.engine_phase_ms, 1),
                        },
                    }
                )
                if s_.blocks is not None:
                    stats["blocks"] = {
                        "mode": s_.blocks,
                        "from_store": s_.blocks_from_store,
                        "built": s_.blocks_built,
                        "written": s_.blocks_written,
                        "write_errors": s_.blocks_write_errors,
                        "build_failed": s_.blocks_build_failed,
                        "failures": s_.blocks_failures or None,
                        "trades_loaded": s_.blocks_loaded + s_.blocks_body_loads,
                        "stale": s_.blocks_stale,
                        "fallback_trades": s_.blocks_fallback,
                        "read_s": round(s_.blocks_db_read_ms / 1000.0, 3),
                        "assembly_s": round(s_.blocks_assemble_ms / 1000.0, 3),
                        "build_s": round(
                            (s_.blocks_translate_ms + s_.blocks_pack_ms + s_.blocks_template_ms)
                            / 1000.0,
                            3,
                        ),
                        "write_s": round(s_.blocks_store_ms / 1000.0, 3),
                        "decode_s": round(s_.blocks_decode_ms / 1000.0, 3),
                        "request_bytes_max": max(s_.request_bytes, default=None),
                        "request_bytes_total": sum(s_.request_bytes),
                        "response_bytes_total": s_.response_bytes,
                    }
                if s_.client is not None:
                    stats["client"] = {
                        "name": s_.client,
                        "trades": s_.client_trades,
                        "groups": s_.client_groups,
                        "calls": s_.client_calls,
                        "retries": s_.client_retries,
                        "splits": s_.client_splits,
                        "failed_to_own_path": s_.client_failed,
                        "wall_ms": round(s_.client_wall_ms, 1),
                        "pack_ms": round(s_.client_pack_ms, 1),
                        "build_ms": round(s_.client_build_ms, 1),
                        "decode_ms": round(s_.client_decode_ms, 1),
                        "engine_ms": round(sum(s_.client_request_ms), 1),
                        "p50_request_ms": (
                            sorted(s_.client_request_ms)[len(s_.client_request_ms) // 2]
                            if s_.client_request_ms
                            else None
                        ),
                        "max_request_ms": max(s_.client_request_ms, default=None),
                    }
        await store.finish_task(self.deps.rw, self.task_id, status=status, stats=stats, error=error)
        final = await store.maybe_finalize(self.deps.rw, self.run_id)
        if final is not None:
            self.deps.contexts.pop(self.run_id, None)
            _log.info("orchestrator.runner.run_finished", run_id=self.run_id, status=final)

    @property
    def _st(self) -> _RunState:
        assert self.state is not None  # nosec B101 -- set by execute() first
        return self.state

    @property
    def _concurrency(self) -> int:
        return self._st.config.max_concurrency or self.deps.settings.pricing_max_concurrency

    @property
    def _limiter(self) -> AdaptiveLimiter:
        if self.limiter is None:  # a state without a context limiter (tests)
            self.limiter = AdaptiveLimiter(self._concurrency, adaptive=False)
        return self.limiter


async def execute_task(deps: RunDeps, task: dict[str, Any]) -> str:
    """Execute one claimed task; returns its final status."""

    token = PIN.set(None)
    try:
        return await TaskExecutor(deps, task).execute()
    finally:
        PIN.reset(token)


__all__ = [
    "CountingEngineClient",
    "RunContext",
    "RunDeps",
    "TaskExecutor",
    "classify",
    "convert",
    "execute_task",
    "fx_table",
    "load_run_context",
    "result_currency",
]
