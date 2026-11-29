"""The runner on the engine's batch client (vendored 0.17.3 ``quantra_client.batch``).

* every product the runner batches has a codec and a method key;
* ``RUN_ENGINE_CLIENT``: ``auto`` (default) sends a task through the client
  only for the products of ``AUTO_KINDS``, at or above the trade threshold and
  with a pool (more than 2 usable CPUs); ``own`` never; ``batch`` always;
* the pool's size follows the CPUs the container may use, capped at 16;
* through the client, the task's market groups go to ``price_batch`` with the
  run's cap table (``max_trades``), the deadline, the request id and the
  cancel hook; chunks priced (``on_result``) are recorded, failed chunks go
  to the own path (split down to the bad trades, codes as before), engine
  deadlines are timed out, a cancel leaves trades unpriced, a batch deadline
  hands its unsent trades to the own path;
* the vendored module packs our request objects exactly like
  :func:`pack_request` (its ``force_defaults``), prices through a call hook
  with ``on_result``, and a ``BatchPool`` (forkserver) packs our pickled
  requests to the same bytes.
"""

from __future__ import annotations

import copy
import dataclasses
import os
import pickle
import uuid
from dataclasses import dataclass, field
from types import SimpleNamespace
from typing import Any, cast

import pytest

from quantra_common.engine_client import EngineRpc
from quantra_common.engine_client._generated.quantra.PriceVanillaSwapRequest import (
    PriceVanillaSwapRequest,
)
from quantra_orchestrator.pricing._translator import ResolvedMarketData
from quantra_orchestrator.pricing.market_bundle import pack_request
from quantra_orchestrator.pricing.swap_ir.engine_io import build_swap_ir_request_object
from quantra_orchestrator.runs import engine_batch
from quantra_orchestrator.runs.executor import ProductStats, RunDeps
from quantra_orchestrator.runs.products import PreparedMarket

from . import test_runs_unit as unit
from .test_market_bundle import _market, _swap


def _request(n: int = 5) -> Any:
    return build_swap_ir_request_object(
        [_swap(i) for i in range(n)], resolved=_market(uuid.uuid4())
    )


def test_every_batched_product_has_a_codec_and_a_method_key() -> None:
    from quantra_orchestrator.runs.products import BATCH_PRODUCTS  # noqa: PLC0415

    assert set(engine_batch.CODECS) == set(BATCH_PRODUCTS)
    for rpc in (
        EngineRpc.PRICE_EQUITY_OPTION,
        EngineRpc.PRICE_ZERO_COUPON_INFLATION_SWAP,
        EngineRpc.PRICE_YEAR_ON_YEAR_INFLATION_SWAP,
    ):
        assert rpc in engine_batch.METHOD_KEYS


def test_module_error_classes() -> None:
    def err(code: str, reason: str | None = None, text: str = "") -> Any:
        e = Exception(text)
        e.code = SimpleNamespace(name=code)  # type: ignore[attr-defined]
        e.details = {"reason": reason} if reason else None  # type: ignore[attr-defined]
        return e

    assert engine_batch.is_cancelled(err("CANCELLED", "Cancelled"))
    assert engine_batch.is_batch_deadline(err("DEADLINE_EXCEEDED", "BatchDeadline"))
    assert not engine_batch.is_deadline(err("DEADLINE_EXCEEDED", "BatchDeadline"))
    assert engine_batch.is_deadline(err("DEADLINE_EXCEEDED"))
    assert engine_batch.is_overload(err("RESOURCE_EXHAUSTED"))
    assert not engine_batch.is_overload(err("RESOURCE_EXHAUSTED", text="larger than max"))


def _clear(monkeypatch: pytest.MonkeyPatch) -> None:
    for env in (
        engine_batch.MODE_ENV,
        engine_batch.POOL_ENV,
        engine_batch.PROCESSES_ENV,
        engine_batch.POOL_MIN_ENV,
        engine_batch.START_ENV,
    ):
        monkeypatch.delenv(env, raising=False)


def test_mode_values(monkeypatch: pytest.MonkeyPatch) -> None:
    _clear(monkeypatch)
    assert engine_batch.mode() == "auto"
    for raw, want in (
        ("auto", "auto"),
        ("own", "own"),
        ("OFF", "own"),
        ("batch", "batch"),
        ("price_batch", "batch"),
        ("own_pool", "own_pool"),
        ("typo", "own"),
    ):
        monkeypatch.setenv(engine_batch.MODE_ENV, raw)
        assert engine_batch.mode() == want, raw


def test_default_pool_size_follows_usable_cpus(monkeypatch: pytest.MonkeyPatch) -> None:
    _clear(monkeypatch)
    for cpus, want in ((1, 0), (2, 0), (3, 3), (8, 8), (16, 16), (24, 16), (64, 16)):
        monkeypatch.setattr(engine_batch, "usable_cpus", lambda c=cpus: c)
        assert engine_batch.default_processes() == want, cpus
        assert engine_batch.pool_processes() == want
        assert engine_batch.pool_setting() is (want > 0)
    monkeypatch.setattr(engine_batch, "usable_cpus", lambda: 2)
    monkeypatch.setenv(engine_batch.PROCESSES_ENV, "4")
    assert engine_batch.pool_processes() == 4  # explicit wins, even on 2 CPUs
    assert engine_batch.pool_setting()
    monkeypatch.setenv(engine_batch.POOL_ENV, "0")
    assert not engine_batch.pool_setting()


def test_usable_cpus_reads_the_cgroup_quota(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(os, "sched_getaffinity", lambda _pid: set(range(24)))
    monkeypatch.setattr(engine_batch, "_cgroup_cpus", lambda: None)
    assert engine_batch.usable_cpus() == 24
    monkeypatch.setattr(engine_batch, "_cgroup_cpus", lambda: 2)
    assert engine_batch.usable_cpus() == 2
    monkeypatch.setattr(os, "sched_getaffinity", lambda _pid: {0})
    assert engine_batch.usable_cpus() == 1


def test_cgroup_quota_parsing(monkeypatch: pytest.MonkeyPatch, tmp_path: Any) -> None:
    files: dict[str, str] = {}

    class _P:
        def __init__(self, path: str) -> None:
            self.path = path

        def read_text(self) -> str:
            if self.path not in files:
                raise OSError(self.path)
            return files[self.path]

    monkeypatch.setattr(engine_batch, "Path", _P)
    files["/sys/fs/cgroup/cpu.max"] = "max 100000\n"
    assert engine_batch._cgroup_cpus() is None
    files["/sys/fs/cgroup/cpu.max"] = "200000 100000\n"
    assert engine_batch._cgroup_cpus() == 2
    files["/sys/fs/cgroup/cpu.max"] = "250000 100000\n"
    assert engine_batch._cgroup_cpus() == 2
    del files["/sys/fs/cgroup/cpu.max"]
    files["/sys/fs/cgroup/cpu/cpu.cfs_quota_us"] = "-1"
    files["/sys/fs/cgroup/cpu/cpu.cfs_period_us"] = "100000"
    assert engine_batch._cgroup_cpus() is None
    files["/sys/fs/cgroup/cpu/cpu.cfs_quota_us"] = "400000"
    assert engine_batch._cgroup_cpus() == 4


def test_use_client_rule(monkeypatch: pytest.MonkeyPatch) -> None:
    _clear(monkeypatch)
    monkeypatch.setattr(engine_batch, "usable_cpus", lambda: 24)
    # auto: large tasks of the client products only.
    assert engine_batch.use_client("swaps_ir", 2000)
    assert engine_batch.use_client("bonds_fixed", 1000)
    assert not engine_batch.use_client("swaps_ir", 999)
    assert not engine_batch.use_client("swaptions", 2000)
    assert not engine_batch.use_client("not_a_product", 5000)
    monkeypatch.setenv(engine_batch.POOL_MIN_ENV, "500")
    assert engine_batch.use_client("swaps_ir", 500)
    monkeypatch.delenv(engine_batch.POOL_MIN_ENV)
    # 2 CPUs or fewer: no pool, so the own path.
    monkeypatch.setattr(engine_batch, "usable_cpus", lambda: 2)
    assert not engine_batch.use_client("swaps_ir", 20000)
    monkeypatch.setattr(engine_batch, "usable_cpus", lambda: 24)
    monkeypatch.setenv(engine_batch.POOL_ENV, "0")
    assert not engine_batch.use_client("swaps_ir", 20000)
    # own: never; batch: every product with a codec, any size.
    monkeypatch.setenv(engine_batch.MODE_ENV, "own")
    monkeypatch.delenv(engine_batch.POOL_ENV)
    assert not engine_batch.use_client("swaps_ir", 20000)
    monkeypatch.setenv(engine_batch.MODE_ENV, "batch")
    assert engine_batch.use_client("swaptions", 1)
    monkeypatch.setenv(engine_batch.MODE_ENV, "own_pool")
    assert not engine_batch.use_client("swaps_ir", 20000)


def test_packing_choice(monkeypatch: pytest.MonkeyPatch) -> None:
    created: list[Any] = []

    class _Pool:
        closed = False

        def __init__(self, processes: Any, start_method: Any) -> None:
            created.append((processes, start_method))

        def close(self) -> bool:
            self.closed = True
            return True

    module = SimpleNamespace(BatchPool=_Pool)
    _clear(monkeypatch)
    monkeypatch.setattr(engine_batch, "usable_cpus", lambda: 24)
    monkeypatch.setenv(engine_batch.POOL_ENV, "0")
    assert engine_batch.packing(module, 5000) == (None, 0)
    monkeypatch.setenv(engine_batch.PROCESSES_ENV, "3")
    assert engine_batch.packing(module, 5000) == (None, 3)  # the module's pool per batch
    monkeypatch.delenv(engine_batch.POOL_ENV)
    monkeypatch.delenv(engine_batch.PROCESSES_ENV)
    monkeypatch.setenv(engine_batch.START_ENV, "spawn")
    pool, processes = engine_batch.packing(module, 5000)
    assert isinstance(pool, _Pool)
    assert processes is None
    assert created == [(16, "spawn")]  # 24 CPUs, capped at 16
    assert engine_batch.packing(module, 10) == (None, 0)  # below the pool threshold
    assert engine_batch.packing(module, 5000)[0] is pool  # one pool per process
    engine_batch.close_pool()
    assert pool.closed
    # 2 usable CPUs: no pool is ever started.
    monkeypatch.setattr(engine_batch, "usable_cpus", lambda: 2)
    assert engine_batch.packing(module, 5000) == (None, 0)
    assert len(created) == 1


# --------------------------------------------------------------------------- executor


@dataclass
class _FakeGroupResult:
    failures: list[tuple[int, int, Any]] = field(default_factory=list)


class _Err(Exception):
    def __init__(self, code: str, reason: str | None = None) -> None:
        super().__init__(code)
        self.code = SimpleNamespace(name=code)
        self.details = {"reason": reason} if reason else None


class _FakeModule:
    """``price_batch``: chunks of 4; ``bad*`` refused, ``slow*`` times out, ``late*`` is left
    unsent by the batch deadline, ``busy*`` is refused once as overloaded then priced."""

    Client = SimpleNamespace(METHODS={"vanilla_swap": "/quantra.QuantraServer/PriceVanillaSwap"})

    def __init__(self) -> None:
        self.calls: list[list[tuple[str, Any]]] = []
        self.kwargs: dict[str, Any] = {}

    def price_batch(self, target: Any, groups: Any, **kwargs: Any) -> Any:
        del target
        self.kwargs = kwargs
        self.calls.append(list(groups))
        on_call, on_result = kwargs["on_call"], kwargs["on_result"]
        out = []
        calls = 0
        for g, (method, request) in enumerate(groups):
            names = request["names"]
            result = _FakeGroupResult()
            for s in range(0, len(names), 4):
                e = min(len(names), s + 4)
                chunk = names[s:e]
                if any(n.startswith("late") for n in chunk):
                    result.failures.append((s, e, _Err("DEADLINE_EXCEEDED", "BatchDeadline")))
                    continue
                if kwargs["stop"]():
                    result.failures.append((s, e, _Err("CANCELLED", "Cancelled")))
                    continue
                calls += 1
                if any(n.startswith("busy") for n in chunk):
                    on_call(method, g, s, e, 0.001, _Err("RESOURCE_EXHAUSTED"))
                    calls += 1
                if any(n.startswith("slow") for n in chunk):
                    on_call(method, g, s, e, 0.004, _Err("DEADLINE_EXCEEDED"))
                    result.failures.append((s, e, _Err("DEADLINE_EXCEEDED")))
                elif any(n.startswith("bad") for n in chunk):
                    on_call(method, g, s, e, 0.002, _Err("INVALID_ARGUMENT"))
                    result.failures.append((s, e, _Err("INVALID_ARGUMENT")))
                else:
                    on_call(method, g, s, e, 0.003, None)
                    on_result(g, s, e, chunk)
            out.append(result)
        return SimpleNamespace(
            groups=out,
            calls=calls,
            retries=0,
            splits=0,
            wall_seconds=0.01,
            pack_seconds=0.0,
            warnings=[],
        )


def _fake_codec() -> engine_batch.Codec:
    def build(trades: Any, market: Any, shared: Any) -> tuple[EngineRpc, Any]:
        del market, shared
        if any(t.name == "unbuildable" for t in trades):
            raise ValueError("translation error")
        return EngineRpc.PRICE_VANILLA_SWAP, {"names": [t.name for t in trades]}

    def decode(data: Any, trades: Any, rpc: Any, market: Any, shared: Any) -> list[Any]:
        del data, rpc, market, shared
        return [unit._Result(npv=100.0 + len(t.name)) for t in trades]

    return engine_batch.Codec(build, decode)


def _setup(monkeypatch: pytest.MonkeyPatch, *, on: bool) -> tuple[Any, _FakeModule]:
    module = _FakeModule()
    monkeypatch.setenv(engine_batch.MODE_ENV, "batch" if on else "own")
    monkeypatch.setenv(engine_batch.POOL_ENV, "0")
    monkeypatch.setitem(engine_batch.CODECS, "swaps_ir", _fake_codec())
    monkeypatch.setattr(engine_batch, "load_module", lambda: module)
    monkeypatch.setattr(engine_batch, "channel", lambda target: target)
    ex = unit._executor()
    import asyncio  # noqa: PLC0415

    ex.deps = cast(
        "RunDeps",
        SimpleNamespace(
            engine=None,
            ro=None,
            rw=None,
            settings=SimpleNamespace(
                engine_grpc_target="engine:50051",
                engine_timeout_s=30.0,
                pricing_max_concurrency=4,
            ),
            client_lock=asyncio.Lock(),
            chunking="fixed",
            costs=None,
            flush_every=10_000,
        ),
    )
    return ex, module


async def test_switch_on_prices_through_the_client_and_failed_chunks_on_the_own_path(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ex, module = _setup(monkeypatch, on=True)
    fake = unit._FakeProduct()
    names = [f"ok{i}" for i in range(10)]
    names[5] = "bad-x"
    names[1] = "busy"
    market = PreparedMarket(cast("ResolvedMarketData", object()), {})
    other = PreparedMarket(cast("ResolvedMarketData", object()), {})
    entries = unit._entries([*names, "unbuildable"])
    groups = [[(e, market) for e in entries[:10]], [(entries[10], other)]]
    stats = ProductStats(path="batch")
    await ex._send_groups(fake.product(), groups, stats)

    st = ex.state
    assert st is not None
    by_pos = {r["position_id"]: r for r in st.pending_results}
    assert len(by_pos) == 11
    # Client chunks [0,4) and [8,10) priced by the client's decoder (100 + len).
    assert by_pos["pos-0"]["npv"] == 103.0
    assert by_pos["pos-0"]["batch_size"] == 4
    assert by_pos["pos-9"]["npv"] == 103.0
    # The failed chunk [4,8) went to the own path: split down to the bad trade.
    assert by_pos["pos-5"]["status"] == "refused"
    assert by_pos["pos-5"]["error"]["code"] == "engine_invalid_request"
    assert by_pos["pos-4"]["npv"] == 3.0  # the own path's price (len of name)
    # The unbuildable group never went to the client.
    assert by_pos["pos-10"]["npv"] == float(len("unbuildable"))
    assert len(module.calls) == 1
    assert [m for m, _r in module.calls[0]] == ["vanilla_swap"]
    kw = module.kwargs
    assert kw["max_splits"] == 0
    assert kw["timeout"] == 30.0
    assert kw["deadline"] == 30.0
    assert kw["max_trades"] == {"vanilla_swap": 250}
    assert "force_defaults" not in kw  # the module's default (on)
    assert kw["stop"]() is False
    # One call per chunk attempt, the overload refusal included.
    assert sorted(stats.client_request_ms) == [1.0, 2.0, 3.0, 3.0]
    assert stats.request_trades == [4, 2]
    assert stats.backpressure == 1
    assert stats.client == "price_batch"
    assert stats.client_trades == 6
    assert stats.client_failed == 4
    assert st.progress["priced"] == 10
    assert st.progress["refused"] == 1


async def test_swaption_cap_and_explicit_batch_size(monkeypatch: pytest.MonkeyPatch) -> None:
    ex, module = _setup(monkeypatch, on=True)
    fake = unit._FakeProduct()
    product = dataclasses.replace(fake.product(), kind="swaptions")
    monkeypatch.setitem(engine_batch.CODECS, "swaptions", _fake_codec())
    market = PreparedMarket(cast("ResolvedMarketData", object()), {})
    stats = ProductStats(path="batch")
    await ex._send_groups(product, [[(e, market) for e in unit._entries(["a", "b"])]], stats)
    assert module.kwargs["max_trades"] == {"vanilla_swap": 50}


async def test_deadline_chunk_is_timed_out_without_the_own_path(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ex, _module = _setup(monkeypatch, on=True)
    fake = unit._FakeProduct()
    market = PreparedMarket(cast("ResolvedMarketData", object()), {})
    names = ["a", "slow", "c", "d", "e"]
    stats = ProductStats(path="batch")
    await ex._send_groups(fake.product(), [[(e, market) for e in unit._entries(names)]], stats)
    st = ex.state
    assert st is not None
    by_pos = {r["position_id"]: r for r in st.pending_results}
    assert [by_pos[f"pos-{i}"]["status"] for i in range(4)] == ["timed_out"] * 4
    assert by_pos["pos-0"]["error"]["code"] == "engine_timeout"
    assert by_pos["pos-4"]["status"] == "priced"
    assert fake.calls == []  # never resent


async def test_batch_deadline_hands_unsent_trades_to_the_own_path(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ex, _module = _setup(monkeypatch, on=True)
    fake = unit._FakeProduct()
    market = PreparedMarket(cast("ResolvedMarketData", object()), {})
    names = ["a", "b", "c", "d", "late", "f"]
    stats = ProductStats(path="batch")
    await ex._send_groups(fake.product(), [[(e, market) for e in unit._entries(names)]], stats)
    st = ex.state
    assert st is not None
    by_pos = {r["position_id"]: r for r in st.pending_results}
    assert by_pos["pos-0"]["npv"] == 101.0  # client
    assert by_pos["pos-4"]["npv"] == 4.0  # own path
    assert fake.calls == [2]


async def test_cancelled_run_leaves_unsent_trades_unpriced(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ex, module = _setup(monkeypatch, on=True)
    fake = unit._FakeProduct()
    market = PreparedMarket(cast("ResolvedMarketData", object()), {})
    names = ["a", "b", "c", "d", "e"]
    original = module.price_batch

    def cancel_after_first(target: Any, groups: Any, **kwargs: Any) -> Any:
        stop = kwargs["stop"]
        sent = [0]

        def stop_after_one() -> bool:
            sent[0] += 1
            if sent[0] > 1:
                assert ex.state is not None
                ex.state.cancel = True
            return bool(stop())

        return original(target, groups, **{**kwargs, "stop": stop_after_one})

    module.price_batch = cancel_after_first  # type: ignore[method-assign]
    stats = ProductStats(path="batch")
    await ex._send_groups(fake.product(), [[(e, market) for e in unit._entries(names)]], stats)
    st = ex.state
    assert st is not None
    assert sorted(r["position_id"] for r in st.pending_results) == [f"pos-{i}" for i in range(4)]
    assert fake.calls == []


async def test_client_exception_keeps_priced_chunks_and_sends_the_rest_own_path(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ex, module = _setup(monkeypatch, on=True)
    fake = unit._FakeProduct()
    market = PreparedMarket(cast("ResolvedMarketData", object()), {})
    names = ["a", "b", "c", "d", "e", "f"]

    def boom(target: Any, groups: Any, **kwargs: Any) -> Any:
        del target, groups
        kwargs["on_result"](0, 0, 4, names[:4])
        msg = "pool died"
        raise RuntimeError(msg)

    module.price_batch = boom  # type: ignore[method-assign]
    stats = ProductStats(path="batch")
    await ex._send_groups(fake.product(), [[(e, market) for e in unit._entries(names)]], stats)
    st = ex.state
    assert st is not None
    by_pos = {r["position_id"]: r for r in st.pending_results}
    assert len(st.pending_results) == 6  # nothing recorded twice
    assert by_pos["pos-0"]["npv"] == 101.0
    assert by_pos["pos-5"]["npv"] == 1.0
    assert fake.calls == [2]


async def test_switch_off_never_calls_the_client(monkeypatch: pytest.MonkeyPatch) -> None:
    ex, module = _setup(monkeypatch, on=False)
    fake = unit._FakeProduct()
    market = PreparedMarket(cast("ResolvedMarketData", object()), {})
    groups = [[(e, market) for e in unit._entries(["a", "b", "c"])]]
    stats = ProductStats(path="batch")
    await ex._send_groups(fake.product(), groups, stats)
    assert module.calls == []
    assert stats.client is None
    assert fake.calls == [3]


# --------------------------------------------------------------------------- the real module


def _module() -> Any:
    return engine_batch.load_module()


def test_module_packs_our_requests_like_pack_request() -> None:
    module = _module()
    request = _request(7)
    (chunk,), _seconds = module._pack_range(request, "swaps", 0, 7, 8 * 1024 * 1024)
    assert chunk[:2] == (0, 7)
    assert chunk[2] == pack_request(request)
    # A slice packs like the same request holding only those trades.
    (part,), _s = module._pack_range(request, "swaps", 2, 5, 8 * 1024 * 1024)
    sliced = copy.copy(request)
    sliced.swaps = request.swaps[2:5]
    assert part[2] == pack_request(sliced)
    for key in engine_batch.METHOD_KEYS.values():
        assert key in module.Client.METHODS
        assert module.TRADE_LISTS[key] is not None


def test_module_prices_through_a_call_hook_with_on_result() -> None:
    """The real module end to end (no engine): on_result gives every chunk, in order."""

    module = _module()
    from .test_market_bundle import _EchoEngine  # noqa: PLC0415

    echo = _EchoEngine()
    request = _request(9)

    def call(method: str, data: bytes, timeout: float) -> bytes:
        del timeout
        assert method == "vanilla_swap"
        import asyncio  # noqa: PLC0415

        return asyncio.run(echo.call(EngineRpc.PRICE_VANILLA_SWAP, data))

    from quantra_orchestrator.pricing.swap_ir.engine_io import (  # noqa: PLC0415
        decode_swap_ir_response,
    )

    chunks: dict[int, list[float | None]] = {}
    seen: list[tuple[int, int, float, Any]] = []

    def on_result(g: int, start: int, end: int, data: bytes) -> None:
        assert g == 0
        decoded = decode_swap_ir_response(data, expected_count=end - start, overnight=False)
        chunks[start] = [r.npv for r in decoded]

    result = module.price_batch(
        None,
        [("vanilla_swap", request)],
        in_flight=3,
        processes=0,
        max_splits=0,
        max_trades={"vanilla_swap": 4},
        deadline=30.0,
        call=call,
        on_result=on_result,
        on_call=lambda _m, _g, s, e, sec, err: seen.append((s, e, sec, err)),
        stop=lambda: False,
    )
    assert result.ok
    assert [x for k in sorted(chunks) for x in chunks[k]] == [1_000_000.0 + i for i in range(9)]
    # max_trades: no request above 4 trades.
    sizes = [PriceVanillaSwapRequest.GetRootAs(d, 0).SwapsLength() for _r, d in echo.calls]
    assert max(sizes) <= 4
    assert sum(sizes) == 9
    assert len(seen) == len(sizes)
    assert all(err is None for *_x, err in seen)


def test_batch_pool_packs_pickled_requests_to_the_same_bytes() -> None:
    """A forkserver ``BatchPool`` receives our request objects pickled: same bytes."""

    module = _module()
    request = _request(6)
    pool = module.BatchPool(processes=2)
    try:
        got: list[bytes] = []
        done = __import__("threading").Event()

        def ok(res: Any) -> None:
            got.extend(d for _s, _e, d in res[0])
            done.set()

        def failed(exc: BaseException) -> None:
            got.append(repr(exc).encode())
            done.set()

        payload = pickle.dumps(request)
        pool._apply(module._pack_pickled, (payload, "swaps", 0, 8 * 1024 * 1024, True), ok, failed)
        assert done.wait(60)
        assert got == [pack_request(request)]
    finally:
        assert pool.close()


async def test_auto_sends_large_tasks_through_the_client_with_the_pool(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Default mode: a task at the threshold goes to the client with the process pool;
    a smaller task, and swaptions, stay on the own path."""

    ex, module = _setup(monkeypatch, on=True)
    monkeypatch.delenv(engine_batch.MODE_ENV)
    monkeypatch.delenv(engine_batch.POOL_ENV)
    monkeypatch.setenv(engine_batch.POOL_MIN_ENV, "6")
    monkeypatch.setattr(engine_batch, "usable_cpus", lambda: 8)
    pools: list[Any] = []

    class _Pool:
        closed = False

        def __init__(self, processes: Any, start_method: Any) -> None:
            del start_method
            pools.append(processes)

        def close(self) -> bool:
            self.closed = True
            return True

    module.BatchPool = _Pool  # type: ignore[attr-defined]
    fake = unit._FakeProduct()
    market = PreparedMarket(cast("ResolvedMarketData", object()), {})
    try:
        small = [[(e, market) for e in unit._entries([f"s{i}" for i in range(5)])]]
        await ex._send_groups(fake.product(), small, ProductStats(path="batch"))
        assert module.calls == []
        assert fake.calls == [5]
        large = [[(e, market) for e in unit._entries([f"l{i}" for i in range(6)])]]
        stats = ProductStats(path="batch")
        await ex._send_groups(fake.product(), large, stats)
        assert len(module.calls) == 1
        assert module.kwargs["pool"] is not None
        assert module.kwargs["processes"] is None
        assert pools == [8]
        assert stats.client == "price_batch"
        assert fake.calls == [5]
        monkeypatch.setitem(engine_batch.CODECS, "swaptions", _fake_codec())
        swaptions = dataclasses.replace(fake.product(), kind="swaptions")
        await ex._send_groups(swaptions, large, ProductStats(path="batch"))
        assert len(module.calls) == 1
        assert fake.calls == [5, 6]
    finally:
        engine_batch.close_pool()
