"""``/v1/books/{id}/trade-blocks``: the stored per-trade blocks of a book.

A block is one trade's engine table packed alone (``runs/fb_blocks.py``);
runs assemble their engine requests from stored blocks when
``RUN_TRADE_BLOCKS=store`` (``runs/trade_blocks.py``). See
``docs/portfolio.md`` ("Stored trade blocks").
"""

from __future__ import annotations

from uuid import UUID

from fastapi import APIRouter, Depends, Query, status
from sqlalchemy.ext.asyncio import AsyncEngine

from quantra_common.auth.context import AuthContext
from quantra_orchestrator.auth.dependencies import get_auth_context
from quantra_orchestrator.data.engines import get_app_ro_engine, get_app_rw_engine
from quantra_orchestrator.runs import store, trade_blocks
from quantra_orchestrator.runs.api import create_run
from quantra_orchestrator.runs.schemas import (
    RunConfig,
    TradeBlockBuildRequest,
    TradeBlockBuildResponse,
    TradeBlockProduct,
    TradeBlockReason,
    TradeBlockStatus,
)
from quantra_orchestrator.schemas import error_responses
from quantra_orchestrator.settings import OrchestratorSettings, get_orchestrator_settings

router = APIRouter(
    prefix="/v1/books",
    tags=["portfolio", "runs"],
    responses=error_responses(401, 422, 503),
)


@router.get(
    "/{book_id}/trade-blocks",
    response_model=TradeBlockStatus,
    responses=error_responses(404),
    summary="The stored trade blocks of a book: current, stale, missing",
    description=(
        "Per trade of the book's positions (sub-books included by default): ``current`` = "
        "a block exists for the trade's present version under the present schema key; "
        "``stale`` = blocks exist but the trade changed since (or the schema key moved); "
        "``missing`` = none; ``cannot_build`` = trades the book's last block build could not "
        "build, with ``by_product[].reasons`` (code, count, sample message). A block built "
        "on another market context (an index edited, a "
        "CDS valued at another date) counts as current here; the run that needs the other "
        "context builds it again. 404 ``book_not_found``."
    ),
)
async def block_status(
    book_id: UUID,
    ctx: AuthContext = Depends(get_auth_context),
    ro: AsyncEngine = Depends(get_app_ro_engine),
    include_sub_books: bool = Query(default=True),
    settings: OrchestratorSettings = Depends(get_orchestrator_settings),
) -> TradeBlockStatus:
    await store.book_for_run(ro, ctx.uid, str(book_id))
    await trade_blocks.check_engine_schema(settings.engine_http_url, max_age_s=60.0)
    last = await store.last_block_build(ro, ctx.uid, str(book_id))
    rows = await store.block_status(
        ro,
        ctx.uid,
        str(book_id),
        include_sub_books=include_sub_books,
        schema_key=trade_blocks.SCHEMA_KEY,
        failures=(last or {}).get("failures") or None,
    )
    built = [r["last_built"] for r in rows if r["last_built"] is not None]
    return TradeBlockStatus(
        book_id=book_id,
        mode="store" if trade_blocks.mode() == "store" else "off",
        mode_reason=trade_blocks.mode_reason(),
        schema_hash=trade_blocks.SCHEMA_HASH,
        engine_schema_hash=trade_blocks.engine_schema()["engine_schema_hash"],
        trades=sum(int(r["trades"]) for r in rows),
        current=sum(int(r["current"]) for r in rows),
        stale=sum(int(r["stale"]) for r in rows),
        missing=sum(int(r["missing"]) for r in rows),
        cannot_build=sum(int(r["cannot_build"]) for r in rows),
        last_build_run_id=(last or {}).get("id"),
        last_build_snapshot_id=(last or {}).get("snapshot_id"),
        bytes=sum(int(r["bytes"]) for r in rows),
        schema_key=trade_blocks.SCHEMA_KEY,
        last_built_at=max(built) if built else None,
        by_product=[
            TradeBlockProduct(
                product_kind=r["product_kind"],
                trades=int(r["trades"]),
                current=int(r["current"]),
                stale=int(r["stale"]),
                missing=int(r["missing"]),
                cannot_build=int(r["cannot_build"]),
                reasons=[TradeBlockReason(**x) for x in r["reasons"]],
                bytes=int(r["bytes"]),
            )
            for r in rows
        ],
    )


@router.post(
    "/{book_id}/trade-blocks:build",
    status_code=status.HTTP_202_ACCEPTED,
    response_model=TradeBlockBuildResponse,
    responses=error_responses(404, 409),
    summary="Queue a run that builds the book's missing and stale trade blocks",
    description=(
        "A run of kind ``block_build`` (no result rows): every trade of the book whose "
        "block for the snapshot's market context is missing or stale is built and stored. "
        "Follow it with ``GET /v1/runs/{run_id}`` (``timing.blocks``); ``:cancel`` stops it. "
        "The snapshot defaults to the caller's latest frozen one. 404 ``book_not_found`` / "
        "``market_snapshot_not_found``, 422 ``market_snapshot_required``."
    ),
)
async def build_blocks(
    *,
    book_id: UUID,
    payload: TradeBlockBuildRequest | None = None,
    ctx: AuthContext = Depends(get_auth_context),
    rw: AsyncEngine = Depends(get_app_rw_engine),
    ro: AsyncEngine = Depends(get_app_ro_engine),
    settings: OrchestratorSettings = Depends(get_orchestrator_settings),
) -> TradeBlockBuildResponse:
    body = payload or TradeBlockBuildRequest()
    run = await create_run(
        ctx=ctx,
        rw=rw,
        ro=ro,
        settings=settings,
        book_id=str(book_id),
        snapshot_id=str(body.market_snapshot_id) if body.market_snapshot_id else None,
        config=RunConfig(allow_partial=True),
        kind="block_build",
    )
    return TradeBlockBuildResponse(
        run_id=run.id, status=run.status, market_snapshot_id=run.market_snapshot_id
    )


__all__ = ["router"]
