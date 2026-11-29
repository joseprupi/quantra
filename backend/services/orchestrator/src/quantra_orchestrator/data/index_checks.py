"""Write checks of ``/v1/indices``: an index's ``body.fixings_source``.

On create and PATCH, a ``fixings_source`` must be well formed (422
``fixings_source_invalid``) and name a live series of the market-data catalog
(422 ``fixings_series_not_found``). The catalog check reads ``md.canonical_ids``
through the orchestrator's market-data engine; a deployment without one
(no ``POSTGRES_DSN_MD_RW``) checks the shape only.
"""

from __future__ import annotations

from typing import Any

from fastapi import Request
from sqlalchemy.ext.asyncio import AsyncEngine

from quantra_md_ingester.series import get_series
from quantra_orchestrator.pricing.fixings import (
    FixingsSeriesNotFoundError,
    fixings_source_of,
)


def _md_engine(request: Request) -> AsyncEngine | None:
    state = request.app.state
    engine = getattr(state, "md_ro_engine", None) or getattr(state, "md_rw_engine", None)
    return engine if isinstance(engine, AsyncEngine) else None


async def check_index_fixings_source(values: dict[str, Any], request: Request) -> None:
    """Refuse a malformed ``fixings_source`` or one naming an unknown series."""

    body = values.get("body")
    if not isinstance(body, dict):
        return
    source = fixings_source_of(body)
    if source is None:
        return
    engine = _md_engine(request)
    if engine is None:
        return
    async with engine.connect() as conn:
        row = await get_series(conn, source.quote_id)
    if row is None:
        raise FixingsSeriesNotFoundError(source.quote_id, field="body.fixings_source.quote_id")


__all__ = ["check_index_fixings_source"]
