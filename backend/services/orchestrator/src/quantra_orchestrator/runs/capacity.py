"""The engine's reported capacity (engine >= 0.17.1: ``GET /meta`` ``capacity``).

``{workers, healthy, in_flight, pending, max_requests}``, answered by the
engine's HTTP gateway without touching a worker (well under a millisecond
under load). The runner reads it at a run's start (the initial number of
engine requests in flight = ``workers``) and again when the engine pushes
back. ``ENGINE_HTTP_URL`` (optional, e.g. ``http://quantra-engine:8080``)
says where; unset, unreachable, or an engine without the block (0.17.0):
``None`` and the runner falls back to the run's ``max_concurrency``.
"""

from __future__ import annotations

from typing import Any

import httpx
import structlog

_log = structlog.get_logger(__name__)
_TIMEOUT_S = 2.0


def parse_capacity(meta: Any) -> dict[str, int] | None:  # noqa: ANN401 -- JSON
    block = meta.get("capacity") if isinstance(meta, dict) else None
    if not isinstance(block, dict):
        return None
    out: dict[str, int] = {}
    for key in ("workers", "healthy", "in_flight", "pending", "max_requests"):
        value = block.get(key)
        if isinstance(value, int) and not isinstance(value, bool) and value >= 0:
            out[key] = value
    return out if out.get("workers") else None


async def engine_capacity(url: str | None) -> dict[str, int] | None:
    """The engine's capacity block, or ``None`` (not configured, not reported, unreachable)."""

    if not url:
        return None
    try:
        async with httpx.AsyncClient(timeout=_TIMEOUT_S) as client:
            resp = await client.get(url.rstrip("/") + "/meta")
            resp.raise_for_status()
            return parse_capacity(resp.json())
    except Exception as exc:
        _log.info("orchestrator.runner.capacity_unavailable", url=url, error=str(exc)[:200])
        return None


def usable_workers(capacity: dict[str, int] | None) -> int | None:
    """Workers that can take a request (``healthy`` when reported)."""

    if not capacity:
        return None
    healthy = capacity.get("healthy")
    workers = capacity.get("workers")
    if healthy is not None and workers is not None:
        return max(1, min(healthy, workers))
    return workers


__all__ = ["engine_capacity", "parse_capacity", "usable_workers"]
