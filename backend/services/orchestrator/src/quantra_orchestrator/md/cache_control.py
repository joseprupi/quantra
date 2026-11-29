"""Invalidate the orchestrator's resolved-quote cache after market-data writes.

The cache (``app.state.md_cache``) holds resolved quotes for a few minutes.
Every route that changes ``md.*`` values in this process (import, series
delete, point delete) clears it, so the next price reads the new data. Writes
made by another process (the scheduled ingester) are bounded by the cache
TTL instead.
"""

from __future__ import annotations

from typing import Any

import structlog

_log = structlog.get_logger(__name__)


async def clear_quote_cache(app: Any) -> None:  # noqa: ANN401 -- FastAPI/Starlette app
    cache = getattr(app.state, "md_cache", None)
    if cache is None:
        return
    await cache.clear()
    _log.info("orchestrator.md_cache.cleared")


__all__ = ["clear_quote_cache"]
