"""Price a bench book three ways and record where the time goes (portfolio P0).

Usage (from ``backend/``; see ``docs/portfolio-bench.md``)::

    uv run python scripts/bench_portfolio/price_book.py --book 10000 --mode per-trade -k 8
    uv run python scripts/bench_portfolio/price_book.py --book 10000 --mode grouped -b 500
    uv run python scripts/bench_portfolio/price_book.py --book 10000 --mode grouped-fanout \
        -b 250 -k 8 --check-against pfbench_out/results_10000_per-trade_k8.json

Modes:

* ``per-trade``: one ``POST /v1/price/<product>`` per trade (today's path:
  assembly, MD resolution, one engine call, trace + history write), ``-k``
  requests in flight.
* ``grouped``: in-process, through the orchestrator's own code. The book's rows
  are read in one query per product table, grouped by (product, the trade's
  saved ``pricing`` block = its market dependency set); each group is
  assembled + MD-resolved ONCE (the product's ``assemble`` on the group's first
  trade, exactly as the route does) and its trades go to the product's existing
  ``price_<product>_batch`` callable in chunks of ``-b`` trades per engine
  request, one chunk at a time.
* ``grouped-fanout``: as ``grouped`` with ``-k`` chunks in flight (the
  ``EngineBatch`` / ``execute`` seam with a bench chunking policy and a
  semaphore; several engine targets = client-side round robin).
* ``bundled`` / ``bundled-fanout``: grouped by PRODUCT only. Each distinct
  saved ``pricing`` block is still assembled + MD-resolved once, but trades on
  different markets go to the product's ``price_<product>_bundle``, which
  merges compatible markets into one engine request (up to ``-b`` trades per
  request, ``-k`` requests in flight; ``bundled`` = one at a time).

``--no-trace`` sends ``X-Quantra-Trace: off`` on the per-trade route (no trace
rows for the run).

Recorded per run: wall time and its split, engine requests (envoy counter),
trades per request, CPU seconds of the engine / orchestrator / postgres /
market-data containers and of this process, the engine's curve-cache events
(``QUANTRA_CURVE_CACHE_LOG=1`` on the engine), failures. ``--check-against``
asserts every trade's NPV equals the reference run's to 1e-9 (absolute).
``--profile`` writes a cProfile of the run.
"""

# ruff: noqa: PLC0415
from __future__ import annotations

import argparse
import asyncio
import cProfile
import itertools
import json
import math
import pstats
import resource
import subprocess
import time
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, cast
from uuid import UUID

import httpx
from _common import (
    AS_OF,
    BOOK_DIR,
    PRICE_PATHS,
    TABLES,
    JsonDict,
    StackConfig,
    book_path,
    stack_config,
)
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncEngine, create_async_engine

from quantra_common.engine_client import EngineClient, EngineClientConfig, EngineRpc
from quantra_common.md_client import MdClient, MdClientConfig
from quantra_orchestrator.engine.grpc_backend import build_grpc_engine_client
from quantra_orchestrator.md import TtlBoundedQuoteCache
from quantra_orchestrator.pricing._translator import (
    CurveRole,
    ResolvedMarketData,
    resolved_curve_id,
)
from quantra_orchestrator.pricing.bonds import md_resolution as bonds_md
from quantra_orchestrator.pricing.bonds.assembler import assemble_fixed
from quantra_orchestrator.pricing.bonds.engine_io import price_fixed_bond_batch
from quantra_orchestrator.pricing.bonds.models import FixedBondPriceRequest, FixedBondTrade
from quantra_orchestrator.pricing.cds import md_resolution as cds_md
from quantra_orchestrator.pricing.cds.assembler import assemble as assemble_cds
from quantra_orchestrator.pricing.cds.engine_io import price_cds_batch
from quantra_orchestrator.pricing.cds.models import CdsPriceRequest, CdsTrade
from quantra_orchestrator.pricing.concurrency import EngineBatch, execute
from quantra_orchestrator.pricing.swap_ir import md_resolution as swap_md
from quantra_orchestrator.pricing.swap_ir.assembler import assemble as assemble_swap
from quantra_orchestrator.pricing.swap_ir.engine_io import price_swap_ir_batch
from quantra_orchestrator.pricing.swap_ir.models import IrSwapPriceRequest, IrSwapTrade
from quantra_orchestrator.pricing.swaption import md_resolution as swaption_md
from quantra_orchestrator.pricing.swaption.assembler import assemble as assemble_swaption
from quantra_orchestrator.pricing.swaption.engine_io import price_swaption_batch
from quantra_orchestrator.pricing.swaption.models import SwaptionPriceRequest, SwaptionTrade

TOLERANCE = 1e-9


# --------------------------------------------------------------------------- stack probes


def _docker(container: str, *cmd: str) -> str:
    result = subprocess.run(  # noqa: S603 - fixed argv, bench tool
        ["docker", "exec", container, *cmd],  # noqa: S607
        capture_output=True,
        text=True,
        check=False,
    )
    return result.stdout


def container_cpu_s(container: str) -> float:
    for line in _docker(container, "cat", "/sys/fs/cgroup/cpu.stat").splitlines():
        if line.startswith("usage_usec"):
            return int(line.split()[1]) / 1e6
    return math.nan


_ENVOY_PROBE = (
    "import urllib.request;print(urllib.request.urlopen("
    "'http://127.0.0.1:9901/stats?filter=quantra_workers.upstream_rq_total').read().decode())"
)


def envoy_requests(container: str) -> int:
    out = _docker(container, "python3", "-c", _ENVOY_PROBE)
    for line in out.splitlines():
        if line.startswith("cluster.quantra_workers.upstream_rq_total"):
            return int(line.split(":")[1])
    return -1


def curve_cache_events(container: str) -> dict[str, float]:
    """Counts of the engine's curve-cache log events (+ total bootstrap ms)."""

    out = _docker(container, "sh", "-c", "cat /app/.quantra/logs/worker_*.log")
    counts: dict[str, float] = {"bootstrap_ms": 0.0}
    for line in out.splitlines():
        if not line.startswith("[CurveCache] curve="):
            continue
        event = line.split("event=")[1].split()[0]
        counts[event] = counts.get(event, 0) + 1
        if event == "MISS_BOOTSTRAP" and "time=" in line:
            counts["bootstrap_ms"] += float(line.split("time=")[1].rstrip("ms"))
    return counts


@dataclass
class Probe:
    cpu: dict[str, float]
    envoy: int
    cache: dict[str, float]
    self_cpu: float

    @classmethod
    def take(cls, engines: Sequence[str], cfg: StackConfig) -> Probe:
        names = [
            *engines,
            cfg.container("orchestrator"),
            cfg.container("postgres"),
            cfg.container("market-data"),
        ]
        usage = resource.getrusage(resource.RUSAGE_SELF)
        cache: dict[str, float] = {}
        for engine in engines:
            for k, v in curve_cache_events(engine).items():
                cache[k] = cache.get(k, 0.0) + v
        return cls(
            cpu={n: container_cpu_s(n) for n in names},
            envoy=sum(envoy_requests(e) for e in engines),
            cache=cache,
            self_cpu=usage.ru_utime + usage.ru_stime,
        )

    def delta(self, before: Probe) -> JsonDict:
        return {
            "cpu_s": {k: round(v - before.cpu.get(k, 0.0), 2) for k, v in self.cpu.items()},
            "bench_process_cpu_s": round(self.self_cpu - before.self_cpu, 2),
            "engine_requests": self.envoy - before.envoy,
            "curve_cache": {
                k: round(v - before.cache.get(k, 0.0), 1)
                for k, v in self.cache.items()
                if v - before.cache.get(k, 0.0)
            },
        }


# --------------------------------------------------------------------------- per-trade


async def run_per_trade(
    cfg: StackConfig, trades: list[dict[str, str]], concurrency: int, *, trace: bool = True
) -> tuple[dict[str, float | None], dict[str, str], JsonDict]:
    sem = asyncio.Semaphore(concurrency)
    npvs: dict[str, float | None] = {}
    errors: dict[str, str] = {}
    limits = httpx.Limits(max_connections=concurrency, max_keepalive_connections=concurrency)

    headers = {} if trace else {"X-Quantra-Trace": "off"}
    async with httpx.AsyncClient(
        base_url=cfg.orch_url, timeout=300.0, limits=limits, headers=headers
    ) as client:

        async def one(trade: dict[str, str]) -> None:
            path, key = PRICE_PATHS[trade["product"]]
            body: JsonDict = {key: trade["id"], "as_of": AS_OF.isoformat()}
            if trade["product"] == "swap_ir":
                body["include_flows"] = False
            async with sem:
                resp = await client.post(path, json=body)
            if resp.status_code == httpx.codes.OK:
                npvs[trade["id"]] = resp.json()["result"]["npv"]
            else:
                errors[trade["id"]] = f"{resp.status_code} {resp.text[:300]}"

        await asyncio.gather(*(one(t) for t in trades))
    return npvs, errors, {"requests_http": len(trades)}


# --------------------------------------------------------------------------- grouped


@dataclass
class Group:
    product: str
    key: str
    rows: list[JsonDict] = field(default_factory=list)


class ChunkPolicy:
    """Bench planner: consecutive chunks of at most ``size`` trades per engine call."""

    def __init__(self, size: int) -> None:
        self.size = size

    def plan[T](self, trades: Sequence[T]) -> list[EngineBatch[T]]:
        return [
            EngineBatch(trades=tuple(trades[i : i + self.size]), shared_inputs={})
            for i in range(0, len(trades), self.size)
        ]


class RoundRobinEngineClient(EngineClient):
    """Spread calls over several engine targets (two replicas without a balancer)."""

    def __init__(self, clients: Sequence[EngineClient]) -> None:
        self._clients = list(clients)
        self._next = itertools.cycle(range(len(self._clients)))

    async def call(self, rpc: EngineRpc, request_bytes: bytes) -> bytes:
        return await self._clients[next(self._next)].call(rpc, request_bytes)

    async def close(self) -> None:
        for client in self._clients:
            await client.close()


@dataclass(frozen=True)
class Failed:
    error: str


BatchFn = Callable[[EngineClient, EngineBatch[Any]], Awaitable[Sequence[Any]]]


_BATCH_FNS: dict[str, Callable[..., Awaitable[Sequence[Any]]]] = {
    "swap_ir": price_swap_ir_batch,
    "bonds_fixed": price_fixed_bond_batch,
    "cds": price_cds_batch,
    "swaption": price_swaption_batch,
}


async def prepare_group(
    group: Group, *, owner: str, ro: AsyncEngine, md: MdClient
) -> tuple[list[Any], BatchFn]:
    """Assemble + MD-resolve the group's market once; typed trades + the batch callable."""

    typed, resolved = await prepare_market(group, owner=owner, ro=ro, md=md)
    batch_fn = _BATCH_FNS[group.product]

    async def fn(eng: EngineClient, b: EngineBatch[Any]) -> Sequence[Any]:
        return await batch_fn(eng, b, resolved=resolved)

    return typed, fn


async def prepare_market(
    group: Group, *, owner: str, ro: AsyncEngine, md: MdClient
) -> tuple[list[Any], ResolvedMarketData]:
    """Assemble + MD-resolve the group's market once; typed trades + the resolved market.

    Mirrors the product route between ``assemble`` and ``execute`` (see
    ``pricing/<product>/api.py``), on the group's first trade.
    """

    first = UUID(group.rows[0]["id"])
    as_of = AS_OF
    if group.product == "swap_ir":
        a = await assemble_swap(
            request=IrSwapPriceRequest(swap_id=first, as_of=as_of, include_flows=False),
            owner_uid=owner,
            ro_engine=ro,
        )
        quotes = await swap_md.resolve(
            curves=a.curves, as_of=as_of, snapshot=a.snapshot, md_client=md
        )
        resolved = ResolvedMarketData(
            as_of=as_of.isoformat(),
            curves=tuple(a.curves),
            quotes=tuple(quotes),
            curve_roles=a.curve_roles(),
            index=a.index,
            include_flows=False,
        )
        swaps = [
            IrSwapTrade(swap_id=r["id"], name=r["name"], swap=r["request"]) for r in group.rows
        ]

        return list(swaps), resolved
    if group.product == "bonds_fixed":
        fb = await assemble_fixed(
            request=FixedBondPriceRequest(bond_id=first, as_of=as_of), owner_uid=owner, ro_engine=ro
        )
        bond_quotes = await bonds_md.resolve(
            curves=[fb.discount_curve], as_of=as_of, snapshot=fb.snapshot, md_client=md
        )
        resolved = ResolvedMarketData(
            as_of=as_of.isoformat(),
            curves=(fb.discount_curve,),
            quotes=tuple(bond_quotes),
            curve_roles={CurveRole.DISCOUNT: resolved_curve_id(fb.discount_curve)},
        )
        bonds = [
            FixedBondTrade(bond_id=r["id"], name=r["name"], bond=r["request"]) for r in group.rows
        ]

        return list(bonds), resolved
    if group.product == "cds":
        c = await assemble_cds(
            request=CdsPriceRequest(cds_id=first, as_of=as_of), owner_uid=owner, ro_engine=ro
        )
        cds_quotes = await cds_md.resolve(
            curves=[c.discount_curve], as_of=as_of, snapshot=c.snapshot, md_client=md
        )
        resolved = ResolvedMarketData(
            as_of=as_of.isoformat(),
            curves=(c.discount_curve,),
            quotes=tuple(cds_quotes),
            curve_roles={CurveRole.DISCOUNT: resolved_curve_id(c.discount_curve)},
            credit_curve=c.credit_curve,
        )
        cdss = [CdsTrade(cds_id=r["id"], name=r["name"], cds=r["request"]) for r in group.rows]

        return list(cdss), resolved
    s = await assemble_swaption(
        request=SwaptionPriceRequest(swaption_id=first, as_of=as_of), owner_uid=owner, ro_engine=ro
    )
    swaption_quotes = await swaption_md.resolve(
        curves=s.curves,
        vol_surface=s.vol_surface,
        as_of=as_of,
        snapshot=s.snapshot,
        md_client=md,
    )
    resolved = ResolvedMarketData(
        as_of=as_of.isoformat(),
        curves=tuple(s.curves),
        quotes=tuple(swaption_quotes),
        curve_roles=s.curve_roles(),
        index=s.index,
        vol_surfaces=(s.vol_surface,),
        models=(s.swaption_model,),
    )
    swaptions = [
        SwaptionTrade(swaption_id=r["id"], name=r["name"], swaption=r["request"])
        for r in group.rows
    ]

    return list(swaptions), resolved


async def load_groups(ro: AsyncEngine, owner: str, trades: list[dict[str, str]]) -> list[Group]:
    """One query per product table; group by (product, saved ``pricing`` block)."""

    groups: dict[tuple[str, str], Group] = {}
    by_product: dict[str, list[UUID]] = {}
    for trade in trades:
        by_product.setdefault(trade["product"], []).append(UUID(trade["id"]))
    async with ro.connect() as conn:
        for product, ids in by_product.items():
            sql = text(
                f"SELECT id::text AS id, name, request FROM {TABLES[product]} "  # noqa: S608
                "WHERE owner_uid = :owner AND deleted_at IS NULL AND id = ANY(:ids)"
            )
            rows = (await conn.execute(sql, {"owner": owner, "ids": ids})).mappings().all()
            order = {str(i): n for n, i in enumerate(ids)}
            for row in sorted(rows, key=lambda r: order[r["id"]]):
                request = dict(row["request"])
                key = json.dumps(request.get("pricing"), sort_keys=True)
                group = groups.setdefault((product, key), Group(product=product, key=key))
                group.rows.append({"id": row["id"], "name": row["name"], "request": request})
    return list(groups.values())


async def run_grouped(
    cfg: StackConfig,
    trades: list[dict[str, str]],
    *,
    batch_size: int,
    concurrency: int,
) -> tuple[dict[str, float | None], dict[str, str], JsonDict]:
    ro = create_async_engine(cfg.dsn_app_ro, pool_size=5)
    cache = TtlBoundedQuoteCache(max_entries=10_000, ttl_s=300.0)
    transport = httpx.AsyncClient(base_url=cfg.md_url, timeout=10.0)
    md = MdClient(MdClientConfig(base_url=cfg.md_url), cache=cache, client=transport)
    engines = [
        build_grpc_engine_client(
            target=t, config=EngineClientConfig(address=t, timeout_s=300.0, max_retries=0)
        )
        for t in cfg.engine_targets
    ]
    engine: EngineClient = engines[0] if len(engines) == 1 else RoundRobinEngineClient(engines)
    sem = asyncio.Semaphore(concurrency)
    timings: JsonDict = {}
    npvs: dict[str, float | None] = {}
    errors: dict[str, str] = {}
    try:
        t0 = time.monotonic()
        groups = await load_groups(ro, cfg.owner_uid, trades)
        t1 = time.monotonic()
        prepared = [await prepare_group(g, owner=cfg.owner_uid, ro=ro, md=md) for g in groups]
        t2 = time.monotonic()

        def guarded(fn: BatchFn) -> BatchFn:
            async def inner(eng: EngineClient, batch: EngineBatch[Any]) -> Sequence[Any]:
                async with sem:
                    try:
                        return await fn(eng, batch)
                    except Exception as exc:
                        return [Failed(f"{type(exc).__name__}: {exc}"[:300])] * len(batch.trades)

            return inner

        results = await asyncio.gather(
            *(
                execute(
                    ChunkPolicy(batch_size),
                    engine,
                    typed,
                    price_batch=guarded(fn),
                    # What each route passes: only the CDS wire builder reads one.
                    shared_inputs={"as_of": AS_OF.isoformat()} if g.product == "cds" else {},
                )
                for g, (typed, fn) in zip(groups, prepared, strict=True)
            )
        )
        t3 = time.monotonic()
        for group, group_results in zip(groups, results, strict=True):
            for row, result in zip(group.rows, group_results, strict=True):
                if isinstance(result, Failed):
                    errors[row["id"]] = result.error
                else:
                    npvs[row["id"]] = cast("float | None", result.npv)
        sizes = [len(g.rows) for g in groups]
        timings = {
            "load_rows_s": round(t1 - t0, 3),
            "assemble_and_md_s": round(t2 - t1, 3),
            "engine_phase_s": round(t3 - t2, 3),
            "groups": [
                {"product": g.product, "trades": len(g.rows), "pricing": json.loads(g.key)}
                for g in groups
            ],
            "engine_calls_planned": sum(math.ceil(n / batch_size) for n in sizes),
        }
    finally:
        await engine.close()
        await transport.aclose()
        await ro.dispose()
    return npvs, errors, timings


async def run_bundled(
    cfg: StackConfig,
    trades: list[dict[str, str]],
    *,
    batch_size: int,
    concurrency: int,
) -> tuple[dict[str, float | None], dict[str, str], JsonDict]:
    """Grouped by product; markets merged per request by ``price_<product>_bundle``."""

    # Imported here (PLC0415 off for this file) so the grouped modes still run
    # on code without bundles.
    from quantra_orchestrator.pricing.bonds.engine_io import price_fixed_bond_bundle
    from quantra_orchestrator.pricing.cds.engine_io import price_cds_bundle
    from quantra_orchestrator.pricing.market_bundle import BundleItem
    from quantra_orchestrator.pricing.swap_ir.engine_io import price_swap_ir_bundle
    from quantra_orchestrator.pricing.swaption.engine_io import price_swaption_bundle

    ro = create_async_engine(cfg.dsn_app_ro, pool_size=5)
    cache = TtlBoundedQuoteCache(max_entries=10_000, ttl_s=300.0)
    transport = httpx.AsyncClient(base_url=cfg.md_url, timeout=10.0)
    md = MdClient(MdClientConfig(base_url=cfg.md_url), cache=cache, client=transport)
    engines = [
        build_grpc_engine_client(
            target=t, config=EngineClientConfig(address=t, timeout_s=300.0, max_retries=0)
        )
        for t in cfg.engine_targets
    ]
    engine: EngineClient = engines[0] if len(engines) == 1 else RoundRobinEngineClient(engines)
    npvs: dict[str, float | None] = {}
    errors: dict[str, str] = {}
    try:
        t0 = time.monotonic()
        groups = await load_groups(ro, cfg.owner_uid, trades)
        t1 = time.monotonic()
        by_product: dict[str, list[tuple[str, Any]]] = {}
        markets = 0
        for group in groups:
            typed, resolved = await prepare_market(group, owner=cfg.owner_uid, ro=ro, md=md)
            markets += 1
            by_product.setdefault(group.product, []).extend(
                (row["id"], BundleItem(trade, resolved))
                for row, trade in zip(group.rows, typed, strict=True)
            )
        t2 = time.monotonic()

        async def product_run(product: str, rows: list[tuple[str, Any]]) -> None:
            items = [item for _id, item in rows]
            opts = {"max_trades": batch_size, "max_concurrency": concurrency}
            try:
                if product == "swap_ir":
                    results: Sequence[Any] = await price_swap_ir_bundle(engine, items, **opts)
                elif product == "bonds_fixed":
                    results = await price_fixed_bond_bundle(engine, items, **opts)
                elif product == "cds":
                    results = await price_cds_bundle(
                        engine, items, {"as_of": AS_OF.isoformat()}, **opts
                    )
                else:
                    results = await price_swaption_bundle(engine, items, **opts)
            except Exception as exc:
                for trade_id, _item in rows:
                    errors[trade_id] = f"{type(exc).__name__}: {exc}"[:300]
                return
            for (trade_id, _item), result in zip(rows, results, strict=True):
                npvs[trade_id] = cast("float | None", result.npv)

        if concurrency == 1:
            for product, rows in by_product.items():
                await product_run(product, rows)
        else:
            await asyncio.gather(*(product_run(p, r) for p, r in by_product.items()))
        t3 = time.monotonic()
        timings: JsonDict = {
            "load_rows_s": round(t1 - t0, 3),
            "assemble_and_md_s": round(t2 - t1, 3),
            "engine_phase_s": round(t3 - t2, 3),
            "markets": markets,
            "groups": [
                {"product": p, "trades": len(r), "markets": len({id(i.market) for _x, i in r})}
                for p, r in by_product.items()
            ],
        }
    finally:
        await engine.close()
        await transport.aclose()
        await ro.dispose()
    return npvs, errors, timings


# --------------------------------------------------------------------------- driver


def compare(npvs: dict[str, float | None], reference_path: Path) -> JsonDict:
    reference = json.loads(reference_path.read_text(encoding="utf-8"))["npv"]
    mismatches = []
    max_abs = 0.0
    for trade_id, value in npvs.items():
        ref = reference.get(trade_id)
        if value is None or ref is None:
            continue
        diff = abs(value - ref)
        max_abs = max(max_abs, diff)
        if diff > TOLERANCE:
            mismatches.append({"id": trade_id, "npv": value, "reference": ref})
    missing = sorted(set(reference) - set(npvs))
    return {
        "reference": str(reference_path),
        "compared": len(npvs),
        "max_abs_diff": max_abs,
        "mismatches": mismatches[:20],
        "mismatch_count": len(mismatches),
        "missing_vs_reference": len(missing),
    }


async def run(args: argparse.Namespace) -> JsonDict:
    cfg = stack_config()
    book = json.loads(book_path(args.book).read_text(encoding="utf-8"))
    trades: list[dict[str, str]] = book["trades"]
    before = Probe.take(cfg.engine_containers, cfg)
    started = time.monotonic()
    if args.mode == "per-trade":
        npvs, errors, extra = await run_per_trade(
            cfg, trades, args.concurrency, trace=not args.no_trace
        )
    elif args.mode.startswith("bundled"):
        npvs, errors, extra = await run_bundled(
            cfg,
            trades,
            batch_size=args.batch_size,
            concurrency=1 if args.mode == "bundled" else args.concurrency,
        )
    else:
        concurrency = 1 if args.mode == "grouped" else args.concurrency
        npvs, errors, extra = await run_grouped(
            cfg, trades, batch_size=args.batch_size, concurrency=concurrency
        )
    wall = time.monotonic() - started
    await asyncio.sleep(0.5)  # let workers flush their logs
    after = Probe.take(cfg.engine_containers, cfg)
    probe = after.delta(before)
    requests = probe["engine_requests"]
    summary: JsonDict = {
        "book": args.book,
        "trades": len(trades),
        "mode": args.mode,
        "concurrency": args.concurrency if args.mode not in ("grouped", "bundled") else 1,
        "trace": not args.no_trace if args.mode == "per-trade" else None,
        "orchestrator_container": cfg.container("orchestrator"),
        "postgres_container": cfg.container("postgres"),
        "batch_size": args.batch_size if args.mode != "per-trade" else 1,
        "engine_targets": list(cfg.engine_targets),
        "wall_s": round(wall, 3),
        "trades_per_s": round(len(trades) / wall, 1) if wall else None,
        "priced": len(npvs),
        "failed": len(errors),
        "trades_per_engine_request": round(len(trades) / requests, 1) if requests > 0 else None,
        **probe,
        **extra,
    }
    if errors:
        summary["error_samples"] = dict(itertools.islice(errors.items(), 5))
    if args.check_against:
        summary["check"] = compare(npvs, Path(args.check_against))
    label = args.label or (
        f"{args.book}_{args.mode}_k{summary['concurrency']}_b{summary['batch_size']}"
        f"_e{len(cfg.engine_targets)}{'' if not args.no_trace else '_notrace'}"
    )
    summary["label"] = label
    out = BOOK_DIR / f"results_{label}.json"
    out.write_text(
        json.dumps({"summary": summary, "npv": npvs, "errors": errors}, indent=1),
        encoding="utf-8",
    )
    summary["results_file"] = str(out)
    return summary


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--book", required=True, help="book name (pfbench_out/book_<name>.json)")
    parser.add_argument(
        "--mode",
        choices=["per-trade", "grouped", "grouped-fanout", "bundled", "bundled-fanout"],
        default="per-trade",
    )
    parser.add_argument(
        "--no-trace", action="store_true", help="per-trade: send X-Quantra-Trace: off"
    )
    parser.add_argument("-k", "--concurrency", type=int, default=1)
    parser.add_argument("-b", "--batch-size", type=int, default=500)
    parser.add_argument("--check-against", help="results file of a reference run")
    parser.add_argument("--profile", help="write a cProfile of the run to this path")
    parser.add_argument("--label", help="results file label (default: derived)")
    args = parser.parse_args(argv)

    if args.profile:
        profiler = cProfile.Profile()
        summary = profiler.runcall(asyncio.run, run(args))
        profiler.dump_stats(args.profile)
        stats = pstats.Stats(profiler).sort_stats("cumulative")
        stats.print_stats(40)
    else:
        summary = asyncio.run(run(args))
    print(json.dumps(summary, indent=1))
    check = summary.get("check")
    if isinstance(check, dict) and check["mismatch_count"]:
        raise SystemExit(f"{check['mismatch_count']} NPV mismatches vs {check['reference']}")


if __name__ == "__main__":
    main()
