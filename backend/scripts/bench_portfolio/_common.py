"""Shared configuration for the portfolio P0 bench (``make_book`` / ``price_book``).

Everything here is about reaching an isolated stack (project ``pfbench``) and
finding the seeded example market objects by name. No pricing logic lives here.

Environment (defaults match ``docs/portfolio-bench.md``):

* ``PFBENCH_ORCH_URL``      orchestrator base URL (``http://127.0.0.1:18300``)
* ``PFBENCH_MD_URL``        market-data service URL (``http://127.0.0.1:18301``)
* ``PFBENCH_DSN_APP_RO``    ``app_ro`` DSN of the stack's Postgres
* ``PFBENCH_ENGINE_TARGETS`` comma-separated engine gRPC targets
  (``127.0.0.1:50300``; two targets = client-side round robin over two replicas)
* ``PFBENCH_OWNER_UID``     owner of the seeded rows (``dev-user``)
* ``PFBENCH_CONTAINER_PREFIX`` the stack's container-name prefix
  (``pfbench``: ``pfbench-orchestrator``, ``pfbench-postgres``, ...)
* ``PFBENCH_ENGINE_CONTAINERS`` comma-separated engine container names, read
  for CPU and curve-cache counters (``<prefix>-engine``)
"""

from __future__ import annotations

import os
from dataclasses import dataclass
from datetime import date
from pathlib import Path
from typing import Any, Final

import httpx

AS_OF: Final[date] = date(2025, 1, 15)
"""The seeded examples' anchor date (``seed_reference_entities.EXAMPLE_ANCHOR``).

The bench stack does not run the roll job, so every example curve stays on this
date and the book prices at it. Trades start one week later (no fixings)."""

EX: Final[str] = "Example · "
BENCH_PREFIX: Final[str] = "pfbench"
BOOK_DIR: Final[Path] = Path(os.environ.get("PFBENCH_OUT", "pfbench_out"))

PRODUCT_PATHS: Final[dict[str, str]] = {
    "swap_ir": "/v1/swaps/ir",
    "bonds_fixed": "/v1/bonds/fixed",
    "cds": "/v1/cds",
    "swaption": "/v1/swaptions",
}
PRICE_PATHS: Final[dict[str, tuple[str, str]]] = {
    "swap_ir": ("/v1/price/swap/ir", "swap_id"),
    "bonds_fixed": ("/v1/price/bonds/fixed", "bond_id"),
    "cds": ("/v1/price/cds", "cds_id"),
    "swaption": ("/v1/price/swaption", "swaption_id"),
}
TABLES: Final[dict[str, str]] = {
    "swap_ir": "app.swaps_ir",
    "bonds_fixed": "app.bonds_fixed",
    "cds": "app.cds",
    "swaption": "app.swaptions",
}


@dataclass(frozen=True, slots=True)
class StackConfig:
    orch_url: str
    md_url: str
    dsn_app_ro: str
    engine_targets: tuple[str, ...]
    owner_uid: str
    engine_containers: tuple[str, ...]
    container_prefix: str = "pfbench"

    def container(self, service: str) -> str:
        return f"{self.container_prefix}-{service}"


def stack_config() -> StackConfig:
    env = os.environ.get
    prefix = env("PFBENCH_CONTAINER_PREFIX", "pfbench")
    return StackConfig(
        orch_url=env("PFBENCH_ORCH_URL", "http://127.0.0.1:18300"),
        md_url=env("PFBENCH_MD_URL", "http://127.0.0.1:18301"),
        dsn_app_ro=env(
            "PFBENCH_DSN_APP_RO", "postgresql+asyncpg://app_ro:app_ro@127.0.0.1:55300/quantra"
        ),
        engine_targets=tuple(
            t for t in env("PFBENCH_ENGINE_TARGETS", "127.0.0.1:50300").split(",") if t
        ),
        owner_uid=env("PFBENCH_OWNER_UID", "dev-user"),
        engine_containers=tuple(
            c for c in env("PFBENCH_ENGINE_CONTAINERS", f"{prefix}-engine").split(",") if c
        ),
        container_prefix=prefix,
    )


@dataclass(frozen=True, slots=True)
class MarketIds:
    """Ids of the seeded example objects the book references (looked up by name)."""

    cs_eur: str
    cs_usd: str
    eur_disc: str
    eur_fwd: str
    usd_disc: str
    idx_euribor6m: str
    idx_estr: str
    idx_sofr: str
    vol_swaption: str
    model_bachelier: str
    credit: str


async def _by_name(client: httpx.AsyncClient, path: str) -> dict[str, str]:
    resp = await client.get(path, params={"limit": 200})
    resp.raise_for_status()
    return {str(item["name"]): str(item["id"]) for item in resp.json()["items"]}


async def lookup_market_ids(client: httpx.AsyncClient) -> MarketIds:
    curves = await _by_name(client, "/v1/curves")
    sets = await _by_name(client, "/v1/curve-sets")
    indices = await _by_name(client, "/v1/indices")
    vols = await _by_name(client, "/v1/vol-surfaces")
    models = await _by_name(client, "/v1/swaption-models")
    credit = await _by_name(client, "/v1/credit-curves")
    return MarketIds(
        cs_eur=sets[f"{EX}EUR curve set"],
        cs_usd=sets[f"{EX}USD curve set"],
        eur_disc=curves[f"{EX}EUR ESTR discount"],
        eur_fwd=curves[f"{EX}EUR Euribor 6M forward"],
        usd_disc=curves[f"{EX}USD SOFR discount"],
        idx_euribor6m=indices["EURIBOR_6M"],
        idx_estr=indices["ESTR"],
        idx_sofr=indices["SOFR"],
        vol_swaption=vols[f"{EX}EUR swaption normal vol (flat 72 bp)"],
        model_bachelier=models[f"{EX}Bachelier (normal vol)"],
        credit=credit[f"{EX}EUR corporate senior (par spreads)"],
    )


def book_path(name: str) -> Path:
    return BOOK_DIR / f"book_{name}.json"


JsonDict = dict[str, Any]
