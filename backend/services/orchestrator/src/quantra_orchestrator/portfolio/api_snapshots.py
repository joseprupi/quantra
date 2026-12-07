"""``/v1/market-snapshots``: build, list, read, label, refreeze, delete / restore.

A snapshot is built and frozen by one ``POST`` (see
:mod:`quantra_orchestrator.portfolio.snapshots`); a frozen snapshot is
immutable apart from ``name`` / ``note`` and ``:refreeze`` (quotes re-resolved
at the same ``as_of``; items unchanged). Pricing with it: ``market_snapshot_id``
on any ``POST /v1/price/*`` (:mod:`quantra_orchestrator.portfolio.pinning`).
"""

from __future__ import annotations

from datetime import date
from typing import Any, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, Header, Query, Response, status
from sqlalchemy.ext.asyncio import AsyncEngine

from quantra_common.auth.context import AuthContext
from quantra_common.md_client import MdClient
from quantra_orchestrator.auth.dependencies import get_auth_context
from quantra_orchestrator.data.dependents import find_dependents
from quantra_orchestrator.data.engines import get_app_ro_engine, get_app_rw_engine
from quantra_orchestrator.data.repository import CrudRepository
from quantra_orchestrator.data.routers import (
    _expected_version,
    _parse_sort,
    _set_etag,
    decode_change_reason,
    name_query,
)
from quantra_orchestrator.data.schemas import (
    Dependent,
    DependentList,
    EntityVersionDetail,
    EntityVersionList,
    EntityVersionSummary,
    PageMeta,
)
from quantra_orchestrator.data.specs import MARKET_SNAPSHOTS_SPEC
from quantra_orchestrator.md import get_md_client
from quantra_orchestrator.portfolio import coverage
from quantra_orchestrator.portfolio import snapshots as svc
from quantra_orchestrator.portfolio.kinds import ItemKind
from quantra_orchestrator.portfolio.schemas import (
    MarketSnapshotCreate,
    MarketSnapshotPage,
    MarketSnapshotResponse,
    MarketSnapshotUpdate,
    RefreezeRequest,
    SnapshotCoverage,
    SnapshotItem,
    SnapshotItemPage,
    SnapshotQuote,
    SnapshotQuotePage,
)
from quantra_orchestrator.runs.store import book_for_run
from quantra_orchestrator.schemas import error_responses

_REASON = Header(default=None, alias="X-Change-Reason", description="Audit-trail reason.")
_IF_MATCH = Header(default=None, alias="If-Match", description="Expected current version.")

router = APIRouter(
    prefix="/v1/market-snapshots",
    tags=["portfolio", "data:market-snapshots"],
    responses=error_responses(401, 422, 503),
)


def _repo(rw: AsyncEngine | None = None, ro: AsyncEngine | None = None) -> CrudRepository:
    return CrudRepository(MARKET_SNAPSHOTS_SPEC, rw_engine=rw, ro_engine=ro)


def _respond(response: Response, row: dict[str, Any]) -> MarketSnapshotResponse:
    _set_etag(response, row)
    return MarketSnapshotResponse.model_validate(row)


@router.post(
    "",
    status_code=status.HTTP_201_CREATED,
    response_model=MarketSnapshotResponse,
    responses=error_responses(409, 502),
    summary="Build and freeze a market snapshot",
    description=(
        "Body ``{name, as_of, scope: 'all'}`` (every live market object of the caller at "
        "its current version) or ``{name, as_of, items: [{kind, id, version?}]}`` (those "
        "objects, plus what they reference by id). Every quote the pinned objects link to "
        "is resolved at ``as_of`` (commodity curves and spot prices at their own date) and "
        "frozen; ``unresolved_quotes`` lists the ones market data could not resolve. "
        "``source: auto_eod`` is reserved for the end-of-day job (one per date). The "
        "response carries the items and quotes."
    ),
)
async def create_market_snapshot(
    *,
    payload: MarketSnapshotCreate,
    response: Response,
    ctx: AuthContext = Depends(get_auth_context),
    rw: AsyncEngine = Depends(get_app_rw_engine),
    ro: AsyncEngine = Depends(get_app_ro_engine),
    md_client: MdClient = Depends(get_md_client),
    change_reason: str | None = _REASON,
) -> MarketSnapshotResponse:
    refs = (
        [(str(i.kind), str(i.id), i.version) for i in payload.items]
        if payload.items is not None
        else None
    )
    row = await svc.create_snapshot(
        rw=rw,
        ro=ro,
        md_client=md_client,
        owner_uid=ctx.uid,
        name=payload.name,
        as_of=payload.as_of,
        scope_all=payload.scope == "all",
        refs=refs,
        source=payload.source,
        note=payload.note,
        actor_uid=ctx.uid,
        actor_email=ctx.email,
        change_reason=payload.change_reason or decode_change_reason(change_reason),
    )
    return _respond(response, row)


@router.get(
    "",
    response_model=MarketSnapshotPage,
    summary="List the caller's market snapshots",
    description=(
        "Newest first unless ``sort``; filters ``as_of``, ``source``, ``status``. Items "
        "and quotes are left out (``item_count`` / ``quote_count`` say how many)."
    ),
)
async def list_market_snapshots(
    *,
    ctx: AuthContext = Depends(get_auth_context),
    ro: AsyncEngine = Depends(get_app_ro_engine),
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
    as_of: date | None = Query(default=None),
    source: Literal["manual", "auto_eod"] | None = Query(default=None),
    status_filter: Literal["building", "frozen"] | None = Query(default=None, alias="status"),
    deleted: Literal["exclude", "include", "only"] = Query(default="exclude"),
    sort: str | None = Query(default=None, description="name, created_at or updated_at."),
    q: str | None = Query(
        default=None, max_length=200, description="Name substring (or the snapshot's id)."
    ),
    covers_book_id: UUID | None = Query(
        default=None,
        description=(
            "Only frozen snapshots that pin every market object the positions of this book "
            "(and of the books below it) read: the ones a run of the book can use."
        ),
    ),
) -> MarketSnapshotPage:
    filters: dict[str, Any] = {}
    where, where_binds = name_query(q, has_name=True)
    if covers_book_id is not None:
        await book_for_run(ro, ctx.uid, str(covers_book_id))
        req = await coverage.requirements(ro, ctx.uid, str(covers_book_id))
        filters["status"] = "frozen"
        where = (
            *where,
            "(SELECT count(*) FROM app.market_snapshot_items AS ci "
            "JOIN jsonb_to_recordset(CAST(:cover_items AS jsonb)) AS cr(kind text, id uuid) "
            "ON ci.kind = cr.kind AND ci.entity_id = cr.id WHERE ci.snapshot_id = t.id) "
            "= :cover_count",
        )
        where_binds = {
            **where_binds,
            "cover_items": coverage.required_items_json(req),
            "cover_count": len(req.objects),
        }
    if as_of is not None:
        filters["as_of"] = as_of
    if source is not None:
        filters["source"] = source
    if status_filter is not None:
        filters["status"] = status_filter
    rows = await _repo(ro=ro).list(
        owner_uid=ctx.uid,
        limit=limit + 1,
        offset=offset,
        filters=filters,
        deleted=deleted,
        order_by=_parse_sort(sort),
        where=where,
        where_binds=where_binds,
    )
    has_more = len(rows) > limit
    rows = rows[:limit]
    n = await svc.counts(ro, [str(r["id"]) for r in rows])
    items = [
        MarketSnapshotResponse.model_validate(
            {
                **r,
                "item_count": n.get(str(r["id"]), (0, 0, 0))[0],
                "quote_count": n.get(str(r["id"]), (0, 0, 0))[1],
                "fixing_count": n.get(str(r["id"]), (0, 0, 0))[2],
            }
        )
        for r in rows
    ]
    return MarketSnapshotPage(
        items=items, page=PageMeta(limit=limit, offset=offset, has_more=has_more)
    )


@router.get(
    "/{snapshot_id}",
    response_model=MarketSnapshotResponse,
    responses=error_responses(404),
    summary="Fetch one market snapshot with its items and quotes",
)
async def read_market_snapshot(
    snapshot_id: UUID,
    response: Response,
    ctx: AuthContext = Depends(get_auth_context),
    ro: AsyncEngine = Depends(get_app_ro_engine),
) -> MarketSnapshotResponse:
    row = await svc.read_snapshot(ro, ctx.uid, str(snapshot_id), with_children=True)
    return _respond(response, row)


@router.get(
    "/{snapshot_id}/coverage",
    response_model=SnapshotCoverage,
    responses=error_responses(404),
    summary="Does the snapshot hold every market object a book's trades read?",
    description=(
        "The market objects the book's positions (and, with ``include_sub_books``, those "
        "of the books below it) reference by id, transitively, against the objects the "
        "snapshot pins: ``missing_items`` with the positions that read each, ``covered`` "
        "positions, ``complete``. ``POST /v1/runs`` refuses an incomplete snapshot with "
        "422 ``snapshot_incomplete`` unless ``config.allow_partial``."
    ),
)
async def market_snapshot_coverage(
    snapshot_id: UUID,
    book_id: UUID = Query(),
    include_sub_books: bool = Query(default=True),
    ctx: AuthContext = Depends(get_auth_context),
    ro: AsyncEngine = Depends(get_app_ro_engine),
) -> SnapshotCoverage:
    await svc.read_snapshot(ro, ctx.uid, str(snapshot_id), with_children=False)
    await book_for_run(ro, ctx.uid, str(book_id))
    req = await coverage.requirements(
        ro, ctx.uid, str(book_id), include_sub_books=include_sub_books
    )
    result = coverage.coverage(req, await coverage.snapshot_items(ro, str(snapshot_id)))
    return SnapshotCoverage.model_validate(
        {
            "market_snapshot_id": snapshot_id,
            "book_id": book_id,
            "include_sub_books": include_sub_books,
            **result,
        }
    )


@router.patch(
    "/{snapshot_id}",
    response_model=MarketSnapshotResponse,
    responses=error_responses(404, 409, 412),
    summary="Rename a market snapshot or change its note (nothing else changes)",
)
async def patch_market_snapshot(
    *,
    snapshot_id: UUID,
    payload: MarketSnapshotUpdate,
    response: Response,
    ctx: AuthContext = Depends(get_auth_context),
    rw: AsyncEngine = Depends(get_app_rw_engine),
    ro: AsyncEngine = Depends(get_app_ro_engine),
    change_reason: str | None = _REASON,
    if_match: str | None = _IF_MATCH,
) -> MarketSnapshotResponse:
    await _repo(rw, ro).patch(
        owner_uid=ctx.uid,
        resource_id=snapshot_id,
        updates=payload.model_dump(exclude_unset=True),
        actor_uid=ctx.uid,
        actor_email=ctx.email,
        change_reason=decode_change_reason(change_reason),
        expected_version=_expected_version(if_match),
    )
    row = await svc.read_snapshot(ro, ctx.uid, str(snapshot_id), with_children=False)
    return _respond(response, row)


@router.post(
    "/{snapshot_id}:refreeze",
    response_model=MarketSnapshotResponse,
    responses=error_responses(404, 412, 502),
    summary="Re-resolve the snapshot's quotes at the same as_of (items unchanged)",
)
async def refreeze_market_snapshot(
    *,
    snapshot_id: UUID,
    response: Response,
    payload: RefreezeRequest | None = None,
    ctx: AuthContext = Depends(get_auth_context),
    rw: AsyncEngine = Depends(get_app_rw_engine),
    ro: AsyncEngine = Depends(get_app_ro_engine),
    md_client: MdClient = Depends(get_md_client),
    change_reason: str | None = _REASON,
    if_match: str | None = _IF_MATCH,
) -> MarketSnapshotResponse:
    row = await svc.refreeze_snapshot(
        rw=rw,
        ro=ro,
        md_client=md_client,
        owner_uid=ctx.uid,
        snapshot_id=str(snapshot_id),
        actor_uid=ctx.uid,
        actor_email=ctx.email,
        change_reason=(payload.change_reason if payload else None)
        or decode_change_reason(change_reason),
        expected_version=_expected_version(if_match),
    )
    return _respond(response, row)


@router.get(
    "/{snapshot_id}/items",
    response_model=SnapshotItemPage,
    responses=error_responses(404),
    summary="List the pinned objects of a snapshot (kind, id, version, name)",
)
async def list_market_snapshot_items(
    *,
    snapshot_id: UUID,
    ctx: AuthContext = Depends(get_auth_context),
    ro: AsyncEngine = Depends(get_app_ro_engine),
    kind: ItemKind | None = Query(default=None),
    limit: int = Query(default=200, ge=1, le=1000),
    offset: int = Query(default=0, ge=0),
) -> SnapshotItemPage:
    await _repo(ro=ro).get(owner_uid=ctx.uid, resource_id=snapshot_id)
    rows = await svc.list_items(ro, str(snapshot_id), kind=kind, limit=limit + 1, offset=offset)
    return SnapshotItemPage(
        items=[SnapshotItem.model_validate(r) for r in rows[:limit]],
        page=PageMeta(limit=limit, offset=offset, has_more=len(rows) > limit),
    )


@router.get(
    "/{snapshot_id}/quotes",
    response_model=SnapshotQuotePage,
    responses=error_responses(404),
    summary="List the frozen quote values of a snapshot",
)
async def list_market_snapshot_quotes(
    *,
    snapshot_id: UUID,
    ctx: AuthContext = Depends(get_auth_context),
    ro: AsyncEngine = Depends(get_app_ro_engine),
    q: str | None = Query(default=None, max_length=200, description="Canonical id contains."),
    limit: int = Query(default=200, ge=1, le=1000),
    offset: int = Query(default=0, ge=0),
) -> SnapshotQuotePage:
    await _repo(ro=ro).get(owner_uid=ctx.uid, resource_id=snapshot_id)
    rows = await svc.list_quotes(
        ro, str(snapshot_id), search=q.strip() if q else None, limit=limit + 1, offset=offset
    )
    return SnapshotQuotePage(
        items=[SnapshotQuote.model_validate(r) for r in rows[:limit]],
        page=PageMeta(limit=limit, offset=offset, has_more=len(rows) > limit),
    )


@router.delete(
    "/{snapshot_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    response_class=Response,
    responses=error_responses(404, 412),
    summary="Soft-delete a market snapshot (pricing history keeps its id)",
)
async def delete_market_snapshot(
    *,
    snapshot_id: UUID,
    ctx: AuthContext = Depends(get_auth_context),
    rw: AsyncEngine = Depends(get_app_rw_engine),
    ro: AsyncEngine = Depends(get_app_ro_engine),
    change_reason: str | None = _REASON,
    if_match: str | None = _IF_MATCH,
) -> Response:
    await _repo(rw, ro).soft_delete(
        owner_uid=ctx.uid,
        resource_id=snapshot_id,
        actor_uid=ctx.uid,
        actor_email=ctx.email,
        change_reason=decode_change_reason(change_reason),
        expected_version=_expected_version(if_match),
    )
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post(
    "/{snapshot_id}:restore",
    response_model=MarketSnapshotResponse,
    responses=error_responses(404, 409, 412),
    summary="Restore a soft-deleted market snapshot",
)
async def restore_market_snapshot(
    *,
    snapshot_id: UUID,
    response: Response,
    ctx: AuthContext = Depends(get_auth_context),
    rw: AsyncEngine = Depends(get_app_rw_engine),
    ro: AsyncEngine = Depends(get_app_ro_engine),
    change_reason: str | None = _REASON,
    if_match: str | None = _IF_MATCH,
) -> MarketSnapshotResponse:
    await _repo(rw, ro).restore(
        owner_uid=ctx.uid,
        resource_id=snapshot_id,
        actor_uid=ctx.uid,
        actor_email=ctx.email,
        change_reason=decode_change_reason(change_reason),
        expected_version=_expected_version(if_match),
    )
    row = await svc.read_snapshot(ro, ctx.uid, str(snapshot_id), with_children=False)
    return _respond(response, row)


@router.get(
    "/{snapshot_id}/versions",
    response_model=EntityVersionList,
    responses=error_responses(404),
    summary="List the version history of a market snapshot",
)
async def list_market_snapshot_versions(
    snapshot_id: UUID,
    ctx: AuthContext = Depends(get_auth_context),
    ro: AsyncEngine = Depends(get_app_ro_engine),
) -> EntityVersionList:
    rows = await _repo(ro=ro).list_versions(owner_uid=ctx.uid, resource_id=snapshot_id)
    return EntityVersionList(items=[EntityVersionSummary.model_validate(r) for r in rows])


@router.get(
    "/{snapshot_id}/versions/{version_no}",
    response_model=EntityVersionDetail,
    responses=error_responses(404),
    summary="Fetch one version of a market snapshot",
)
async def get_market_snapshot_version(
    snapshot_id: UUID,
    version_no: int,
    ctx: AuthContext = Depends(get_auth_context),
    ro: AsyncEngine = Depends(get_app_ro_engine),
) -> EntityVersionDetail:
    row = await _repo(ro=ro).get_version(
        owner_uid=ctx.uid, resource_id=snapshot_id, version_no=version_no
    )
    return EntityVersionDetail.model_validate(row)


@router.get(
    "/{snapshot_id}/dependents",
    response_model=DependentList,
    responses=error_responses(404),
    summary="List the live entities that reference a market snapshot",
)
async def market_snapshot_dependents(
    snapshot_id: UUID,
    ctx: AuthContext = Depends(get_auth_context),
    ro: AsyncEngine = Depends(get_app_ro_engine),
) -> DependentList:
    row = await _repo(ro=ro).get(owner_uid=ctx.uid, resource_id=snapshot_id)
    items = await find_dependents(engine=ro, owner_uid=ctx.uid, spec=MARKET_SNAPSHOTS_SPEC, row=row)
    return DependentList(items=[Dependent.model_validate(i) for i in items])


__all__ = ["router"]
