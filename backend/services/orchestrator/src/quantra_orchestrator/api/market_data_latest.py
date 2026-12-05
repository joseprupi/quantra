"""``/v1/market-data/latest-date`` — freshest ingested business day in ``md.*``.

The self-hosted bundle ingests real public feeds (BoE SONIA OIS, US Treasury)
on a daily cron, so the newest ``md.quote_points`` date advances over time.
The portal reads this endpoint to default the pricing As-Of to the freshest
available date, so a fresh user prices the "always current" seeded curves on a
date the feed actually has data for (instead of a stale hard-coded default that
would resolve no quotes).

Owner-agnostic — ``md.*`` is global to the deployment (no ``owner_uid``; the
same principle as ``/v1/market-data/series``). Optional filters:

* ``?source=BOE``   — restrict to one connector's ``quote_points.source`` tag.
* ``?prefix=GBP.RATES.BOE.OIS.`` — restrict to a ``canonical_id`` family
  (more precise than ``source`` when one connector writes several families).

Returns ``latest_date=null`` (HTTP 200) when nothing matches, so the caller can
fall back to its own default rather than treating an empty catalog as an error.
Reads through the ``md_ro`` engine when configured (else ``md_rw``).

Without a filter ``latest-date`` is the freshest day of ANY series (synthetic
index fixings and FX fixings are dated today): it is not a pricing date.
``/v1/market-data/default-as-of`` is the date to price at by default: the
date the seeded examples are at, the rolled curves and the end-of-day
snapshot use (``quantra_common.market_dates``).
"""

from __future__ import annotations

from datetime import date
from typing import Annotated, Final, Literal

import structlog
from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel, Field
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncEngine

from quantra_common.auth.context import AuthContext
from quantra_common.market_dates import families_in_use, market_data_date
from quantra_orchestrator.auth.dependencies import get_auth_context
from quantra_orchestrator.data.engines import get_app_ro_engine, get_md_read_engine
from quantra_orchestrator.schemas import error_responses

_log = structlog.get_logger(__name__)

router = APIRouter(prefix="/v1", tags=["market-data"])

# Four compile-time-literal query forms (no user text ever reaches the SQL
# grammar — filters arrive only as bound parameters). The timestamptz max is
# converted to a calendar date in UTC (quotes are stamped 00:00 UTC), not in
# the session time zone, which would give the previous day east of UTC.
_LATEST: Final[str] = "SELECT (max(as_of) AT TIME ZONE 'UTC')::date AS latest_date"
_SQL_ALL: Final[str] = f"{_LATEST} FROM md.quote_points"
_SQL_SOURCE: Final[str] = f"{_LATEST} FROM md.quote_points WHERE source = :source"
_SQL_PREFIX: Final[str] = (
    f"{_LATEST} FROM md.quote_points WHERE canonical_id LIKE :prefix ESCAPE '\\'"
)
_SQL_SOURCE_PREFIX: Final[str] = (
    f"{_LATEST} FROM md.quote_points "
    "WHERE source = :source AND canonical_id LIKE :prefix ESCAPE '\\'"
)


class LatestDateResponse(BaseModel):
    """The freshest ingested business day (or ``null`` if none) + echoed filters."""

    latest_date: date | None
    source: str | None
    prefix: str | None


def _select_query(source: str | None, prefix: str | None) -> tuple[str, dict[str, str]]:
    params: dict[str, str] = {}
    if source is not None:
        params["source"] = source
    if prefix is not None:
        # ``%`` and ``_`` in the prefix are literal characters, not wildcards.
        escaped = prefix.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
        params["prefix"] = f"{escaped}%"
    if source is not None and prefix is not None:
        return _SQL_SOURCE_PREFIX, params
    if source is not None:
        return _SQL_SOURCE, params
    if prefix is not None:
        return _SQL_PREFIX, params
    return _SQL_ALL, params


@router.get(
    "/market-data/latest-date",
    response_model=LatestDateResponse,
    responses=error_responses(401, 503),
)
async def get_market_data_latest_date(
    ctx: Annotated[AuthContext, Depends(get_auth_context)],
    engine: Annotated[AsyncEngine, Depends(get_md_read_engine)],
    source: Annotated[str | None, Query(description="Filter by connector source tag.")] = None,
    prefix: Annotated[
        str | None, Query(description="Filter by canonical_id prefix (LIKE 'prefix%').")
    ] = None,
) -> LatestDateResponse:
    """Return the latest ingested business day in ``md.quote_points``."""

    src = source.strip() if source and source.strip() else None
    pfx = prefix.strip() if prefix and prefix.strip() else None
    sql, params = _select_query(src, pfx)
    async with engine.connect() as conn:
        result = await conn.execute(text(sql), params)
        row = result.mappings().one_or_none()
    latest = row["latest_date"] if row is not None else None
    _log.info(
        "orchestrator.market_data.latest_date",
        uid=ctx.uid,
        source=src,
        prefix=pfx,
        latest_date=latest.isoformat() if latest else None,
    )
    return LatestDateResponse(latest_date=latest, source=src, prefix=pfx)


# The date the caller's seeded examples are at: the anchor of their registered
# example curves (``app.managed_entities`` role ``example``), else of any curve
# still carrying the seed marker (the roll job registers them on its first run).
_EXAMPLES_DATE_SQL: Final[str] = """
    SELECT coalesce(
      (SELECT max(c.body->'seed_example'->>'anchor') FROM app.curves AS c
        JOIN app.managed_entities AS m ON m.entity_type = 'curves' AND m.entity_id = c.id
          AND m.role = 'example'
        WHERE c.owner_uid = :uid AND c.deleted_at IS NULL),
      (SELECT max(c.body->'seed_example'->>'anchor') FROM app.curves AS c
        WHERE c.owner_uid = :uid AND c.deleted_at IS NULL AND c.body ? 'seed_example')
    ) AS anchor
"""


class DefaultAsOfResponse(BaseModel):
    """The date to price at by default, and where it comes from."""

    as_of: date | None = Field(
        description=(
            "The default pricing date: the date the seeded examples are at (they all "
            "price on it), else the market-data date; null when neither exists (the "
            "client keeps its own fallback)."
        )
    )
    source: Literal["examples", "market_data"] | None = Field(
        description="``examples``: the seeded examples' date; ``market_data``: no examples."
    )
    market_data_date: date | None = Field(
        description=(
            "The latest date on which every loaded curve family has a complete set of "
            "values (US Treasury; Bank of England SONIA OIS with QUANTRA_BOE_DATA=1). "
            "Examples, rolled curves and the end-of-day snapshot roll to it; null when "
            "no family has data (the feeds did not load)."
        )
    )
    examples_date: date | None = Field(description="The date the seeded examples are at.")
    families: dict[str, date] = Field(
        default_factory=dict,
        description="Each loaded curve family (canonical-id prefix) and its latest complete date.",
    )


@router.get(
    "/market-data/default-as-of",
    response_model=DefaultAsOfResponse,
    responses=error_responses(401, 503),
    summary="The date to price at by default (examples, rolled curves and As-Of agree)",
)
async def get_default_as_of(
    ctx: Annotated[AuthContext, Depends(get_auth_context)],
    md_engine: Annotated[AsyncEngine, Depends(get_md_read_engine)],
    app_engine: Annotated[AsyncEngine, Depends(get_app_ro_engine)],
) -> DefaultAsOfResponse:
    """The default pricing date (see :class:`DefaultAsOfResponse`)."""

    async with md_engine.connect() as conn:
        md = await market_data_date(conn, families_in_use())
    async with app_engine.connect() as conn:
        row = (
            (await conn.execute(text(_EXAMPLES_DATE_SQL), {"uid": ctx.uid}))
            .mappings()
            .one_or_none()
        )
    raw = row["anchor"] if row is not None else None
    try:
        examples = date.fromisoformat(raw) if isinstance(raw, str) else None
    except ValueError:
        examples = None
    as_of = examples or md.as_of
    source: Literal["examples", "market_data"] | None = (
        "examples" if examples else ("market_data" if md.as_of else None)
    )
    _log.info(
        "orchestrator.market_data.default_as_of",
        uid=ctx.uid,
        as_of=as_of.isoformat() if as_of else None,
        source=source,
        market_data_date=md.as_of.isoformat() if md.as_of else None,
    )
    return DefaultAsOfResponse(
        as_of=as_of,
        source=source,
        market_data_date=md.as_of,
        examples_date=examples,
        families=dict(md.families),
    )
