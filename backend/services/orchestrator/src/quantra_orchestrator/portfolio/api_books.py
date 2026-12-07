"""``/v1/books`` (a tree of books), their positions, and ``/v1/positions/{id}``.

Books and positions are ordinary versioned entities (``CrudRepository``: owner
scope, audit trail, soft delete / restore, ``If-Match``, dependents). The rules
specific to them:

* a book's parent is another live book of the caller and never the book
  itself or one of its sub-books (422 ``book_cycle``);
* deleting a book that still holds positions or sub-books is refused (409
  ``book_not_empty``) unless ``?cascade=true``, which soft-deletes the
  positions and the sub-books (recursively) in the same transaction;
* a position names a live trade of the caller (404 ``trade_not_found``) and a
  book holds a trade at most once (409 ``position_exists``);
* ``GET /v1/{product}/{id}/positions`` lists the positions holding a trade.
"""

from __future__ import annotations

from collections import defaultdict
from typing import Any, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, Header, Query, Response, status
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncEngine

from quantra_common.auth.context import AuthContext
from quantra_orchestrator.auth.dependencies import get_auth_context
from quantra_orchestrator.data.dependents import find_dependents
from quantra_orchestrator.data.engines import get_app_ro_engine, get_app_rw_engine
from quantra_orchestrator.data.errors import NotFoundError
from quantra_orchestrator.data.repository import CrudRepository
from quantra_orchestrator.data.routers import (
    _expected_version,
    _parse_sort,
    _set_etag,
    decode_change_reason,
)
from quantra_orchestrator.data.schemas import (
    CountedPageMeta,
    Dependent,
    DependentList,
    EntityVersionDetail,
    EntityVersionList,
    EntityVersionSummary,
    PageMeta,
    TradeSummaryFields,
)
from quantra_orchestrator.data.specs import BOOKS_SPEC, POSITIONS_SPEC
from quantra_orchestrator.data.trade_lists import (
    TOTAL_CAP,
    TradeFilters,
    bad_query,
    book_scope,
    like_pattern,
    normalise_currency,
    summary_where,
)
from quantra_orchestrator.portfolio.errors import (
    BookCycleError,
    BookNotEmptyError,
    BookNotFoundError,
    ParentBookNotFoundError,
    PositionExistsError,
    TradeNotFoundError,
)
from quantra_orchestrator.portfolio.kinds import PRODUCT_KINDS, ProductKind
from quantra_orchestrator.portfolio.schemas import (
    BookCreate,
    BookPage,
    BookResponse,
    BookUpdate,
    PositionListPage,
    PositionPage,
    PositionResponse,
    PositionsAdd,
    PositionsRemove,
    PositionsRemoved,
    PositionUpdate,
)
from quantra_orchestrator.schemas import error_responses

_REASON = Header(default=None, alias="X-Change-Reason", description="Audit-trail reason.")
_IF_MATCH = Header(default=None, alias="If-Match", description="Expected current version.")
_MAX_TREE_DEPTH = 64
_TREE_CHUNK = 1000

books_router = APIRouter(
    prefix="/v1/books", tags=["portfolio", "data:books"], responses=error_responses(401, 422, 503)
)
positions_router = APIRouter(
    prefix="/v1/positions", tags=["portfolio"], responses=error_responses(401, 422, 503)
)
trade_positions_router = APIRouter(tags=["portfolio"], responses=error_responses(401, 422, 503))


def _books(rw: AsyncEngine | None = None, ro: AsyncEngine | None = None) -> CrudRepository:
    return CrudRepository(BOOKS_SPEC, rw_engine=rw, ro_engine=ro)


def _positions(rw: AsyncEngine | None = None, ro: AsyncEngine | None = None) -> CrudRepository:
    return CrudRepository(POSITIONS_SPEC, rw_engine=rw, ro_engine=ro)


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


async def _book_counts(
    ro: AsyncEngine, owner_uid: str, book_ids: list[str]
) -> tuple[dict[str, int], dict[str, int]]:
    """``(positions per book, live children per book)`` for ``book_ids``."""

    if not book_ids:
        return {}, {}
    async with ro.connect() as conn:
        pos = (
            await conn.execute(
                text(
                    "SELECT book_id::text AS book_id, count(*) AS n FROM app.positions "
                    "WHERE owner_uid = :uid AND deleted_at IS NULL "
                    "AND book_id::text = ANY(:ids) GROUP BY book_id"
                ),
                {"uid": owner_uid, "ids": book_ids},
            )
        ).mappings()
        positions = {str(r["book_id"]): int(r["n"]) for r in pos}
        kids = (
            await conn.execute(
                text(
                    "SELECT parent_book_id::text AS book_id, count(*) AS n FROM app.books "
                    "WHERE owner_uid = :uid AND deleted_at IS NULL "
                    "AND parent_book_id::text = ANY(:ids) GROUP BY parent_book_id"
                ),
                {"uid": owner_uid, "ids": book_ids},
            )
        ).mappings()
        children = {str(r["book_id"]): int(r["n"]) for r in kids}
    return positions, children


async def _book_response(ro: AsyncEngine, owner_uid: str, row: dict[str, Any]) -> BookResponse:
    positions, children = await _book_counts(ro, owner_uid, [str(row["id"])])
    return BookResponse.model_validate(
        {
            **row,
            "position_count": positions.get(str(row["id"]), 0),
            "child_count": children.get(str(row["id"]), 0),
        }
    )


async def _check_parent(
    ro: AsyncEngine, owner_uid: str, *, book_id: str | None, parent_id: UUID | None
) -> None:
    """The parent exists (live, the caller's) and is not the book or one of its sub-books."""

    if parent_id is None:
        return
    parent = str(parent_id)
    if book_id is not None and parent == book_id:
        raise BookCycleError(book_id=book_id, parent_id=parent)
    async with ro.connect() as conn:
        exists = (
            await conn.execute(
                text(
                    "SELECT 1 FROM app.books WHERE id = CAST(:id AS uuid) "
                    "AND owner_uid = :uid AND deleted_at IS NULL"
                ),
                {"id": parent, "uid": owner_uid},
            )
        ).first()
        if exists is None:
            raise ParentBookNotFoundError(parent)
        if book_id is None:
            return
        # Walk up from the new parent; meeting the book means the parent is below it.
        hit = (
            await conn.execute(
                text(
                    "WITH RECURSIVE up(id, parent_book_id, depth) AS ("
                    " SELECT id, parent_book_id, 0 FROM app.books"
                    " WHERE id = CAST(:parent AS uuid) AND owner_uid = :uid"
                    " UNION ALL"
                    " SELECT b.id, b.parent_book_id, up.depth + 1 FROM app.books AS b"
                    " JOIN up ON b.id = up.parent_book_id"
                    " WHERE b.owner_uid = :uid AND up.depth < :max_depth"
                    ") SELECT 1 FROM up WHERE id = CAST(:book AS uuid) LIMIT 1"
                ),
                {"parent": parent, "book": book_id, "uid": owner_uid, "max_depth": _MAX_TREE_DEPTH},
            )
        ).first()
    if hit is not None:
        raise BookCycleError(book_id=book_id, parent_id=parent)


async def _live_book(ro: AsyncEngine, owner_uid: str, book_id: UUID) -> dict[str, Any]:
    try:
        return await _books(ro=ro).get(owner_uid=owner_uid, resource_id=book_id)
    except NotFoundError as exc:
        raise BookNotFoundError(str(book_id)) from exc


async def _descendants(conn: Any, owner_uid: str, book_id: str) -> list[str]:  # noqa: ANN401
    rows = (
        await conn.execute(
            text(
                "WITH RECURSIVE down(id, depth) AS ("
                " SELECT id, 0 FROM app.books WHERE parent_book_id = CAST(:book AS uuid)"
                " AND owner_uid = :uid AND deleted_at IS NULL"
                " UNION ALL"
                " SELECT b.id, down.depth + 1 FROM app.books AS b JOIN down"
                " ON b.parent_book_id = down.id"
                " WHERE b.owner_uid = :uid AND b.deleted_at IS NULL AND down.depth < :max_depth"
                ") SELECT DISTINCT id::text AS id FROM down"
            ),
            {"book": book_id, "uid": owner_uid, "max_depth": _MAX_TREE_DEPTH},
        )
    ).mappings()
    return [str(r["id"]) for r in rows]


async def _decorate_positions(
    ro: AsyncEngine, owner_uid: str, rows: list[dict[str, Any]]
) -> list[PositionResponse]:
    """Attach the trade and book names (one query per product kind present)."""

    by_kind: dict[str, set[str]] = defaultdict(set)
    book_ids: set[str] = set()
    for row in rows:
        by_kind[str(row["product_kind"])].add(str(row["trade_id"]))
        book_ids.add(str(row["book_id"]))
    names: dict[tuple[str, str], str] = {}
    book_names: dict[str, str] = {}
    async with ro.connect() as conn:
        for kind, ids in by_kind.items():
            spec = PRODUCT_KINDS[kind][0]
            # A trade saved from the portal is a wrapper row whose ``name``
            # column is the portal's local id; the name the product list shows
            # is ``request.name``.
            name_sql = (
                "CASE WHEN request->>'__wrapper__' = 'true' "
                "THEN COALESCE(NULLIF(request->>'name', ''), name) ELSE name END"
                if spec.wrapper_graph_cascade
                else "name"
            )
            result = await conn.execute(
                text(
                    f"SELECT id::text AS id, {name_sql} AS name "  # noqa: S608 -- allow-list
                    f"FROM app.{spec.table} "
                    "WHERE owner_uid = :uid AND deleted_at IS NULL AND id::text = ANY(:ids)"
                ),
                {"uid": owner_uid, "ids": sorted(ids)},
            )
            for r in result.mappings():
                names[(kind, str(r["id"]))] = str(r["name"])
        if book_ids:
            result = await conn.execute(
                text(
                    "SELECT id::text AS id, name FROM app.books "
                    "WHERE owner_uid = :uid AND id::text = ANY(:ids)"
                ),
                {"uid": owner_uid, "ids": sorted(book_ids)},
            )
            book_names = {str(r["id"]): str(r["name"]) for r in result.mappings()}
    return [
        PositionResponse.model_validate(
            {
                **row,
                "trade_name": names.get((str(row["product_kind"]), str(row["trade_id"]))),
                "book_name": book_names.get(str(row["book_id"])),
            }
        )
        for row in rows
    ]


async def _list_positions(
    ro: AsyncEngine,
    owner_uid: str,
    *,
    where: str,
    binds: dict[str, Any],
    limit: int,
    offset: int,
) -> PositionPage:
    columns = ", ".join(
        f"t.{c}::text AS {c}" if c in ("id", "book_id", "trade_id") else f"t.{c}"
        for c in POSITIONS_SPEC.projection_columns
    )
    sql = text(
        f"SELECT {columns}, (SELECT MAX(v.version_no) FROM app.entity_versions AS v "  # noqa: S608
        "WHERE v.entity_type = 'positions' AND v.entity_id = t.id) AS version "
        f"FROM app.positions AS t WHERE t.owner_uid = :uid AND t.deleted_at IS NULL AND {where} "
        "ORDER BY t.created_at ASC, t.id ASC LIMIT :limit OFFSET :offset"
    )
    async with ro.connect() as conn:
        result = await conn.execute(
            sql, {**binds, "uid": owner_uid, "limit": limit + 1, "offset": offset}
        )
        rows = [dict(r) for r in result.mappings().all()]
    has_more = len(rows) > limit
    items = await _decorate_positions(ro, owner_uid, rows[:limit])
    return PositionPage(items=items, page=PageMeta(limit=limit, offset=offset, has_more=has_more))


# ---------------------------------------------------------------------------
# Books
# ---------------------------------------------------------------------------


@books_router.post(
    "",
    status_code=status.HTTP_201_CREATED,
    response_model=BookResponse,
    responses=error_responses(409),
    summary="Create a book",
)
async def create_book(
    *,
    payload: BookCreate,
    response: Response,
    ctx: AuthContext = Depends(get_auth_context),
    rw: AsyncEngine = Depends(get_app_rw_engine),
    ro: AsyncEngine = Depends(get_app_ro_engine),
    change_reason: str | None = _REASON,
) -> BookResponse:
    await _check_parent(ro, ctx.uid, book_id=None, parent_id=payload.parent_book_id)
    row = await _books(rw, ro).create(
        owner_uid=ctx.uid,
        values=payload.model_dump(),
        actor_uid=ctx.uid,
        actor_email=ctx.email,
        change_reason=decode_change_reason(change_reason),
    )
    _set_etag(response, row)
    return BookResponse.model_validate({**row, "position_count": 0, "child_count": 0})


def _tree(rows: list[dict[str, Any]], positions: dict[str, int]) -> list[BookResponse]:
    by_parent: dict[str | None, list[dict[str, Any]]] = defaultdict(list)
    ids = {str(r["id"]) for r in rows}
    for row in rows:
        parent = row.get("parent_book_id")
        key = str(parent) if parent is not None and str(parent) in ids else None
        by_parent[key].append(row)

    seen: set[str] = set()

    def build(row: dict[str, Any]) -> BookResponse:
        rid = str(row["id"])
        seen.add(rid)
        kids = [
            build(k)
            for k in sorted(by_parent.get(rid, []), key=lambda r: str(r["name"]))
            if str(k["id"]) not in seen
        ]
        return BookResponse.model_validate(
            {
                **row,
                "position_count": positions.get(rid, 0),
                "child_count": len(kids),
                "children": kids,
            }
        )

    return [build(r) for r in sorted(by_parent.get(None, []), key=lambda r: str(r["name"]))]


@books_router.get(
    "",
    response_model=BookPage,
    summary="List the caller's books (flat, or nested with ?tree=true)",
    description=(
        "Flat (paged, newest first unless ``sort``) by default. ``tree=true`` returns "
        "every live book nested under its parent (``children``), top-level books in "
        "``items`` sorted by name; ``limit`` / ``offset`` then do not apply. Every book "
        "carries ``position_count`` (live positions held directly) and ``child_count``."
    ),
)
async def list_books(
    *,
    ctx: AuthContext = Depends(get_auth_context),
    ro: AsyncEngine = Depends(get_app_ro_engine),
    tree: bool = Query(default=False, description="Nest books under their parent."),
    limit: int = Query(default=50, ge=1, le=1000),
    offset: int = Query(default=0, ge=0),
    deleted: Literal["exclude", "include", "only"] = Query(default="exclude"),
    sort: str | None = Query(default=None, description="name, created_at or updated_at."),
) -> BookPage:
    repo = _books(ro=ro)
    if tree:
        rows: list[dict[str, Any]] = []
        page_offset = 0
        while True:
            chunk = await repo.list(owner_uid=ctx.uid, limit=_TREE_CHUNK, offset=page_offset)
            rows.extend(chunk)
            if len(chunk) < _TREE_CHUNK:
                break
            page_offset += _TREE_CHUNK
        positions, _children = await _book_counts(ro, ctx.uid, [str(r["id"]) for r in rows])
        items = _tree(rows, positions)
        return BookPage(items=items, page=PageMeta(limit=len(rows), offset=0, has_more=False))
    rows = await repo.list(
        owner_uid=ctx.uid,
        limit=limit + 1,
        offset=offset,
        deleted=deleted,
        order_by=_parse_sort(sort),
    )
    has_more = len(rows) > limit
    rows = rows[:limit]
    positions, children = await _book_counts(ro, ctx.uid, [str(r["id"]) for r in rows])
    items = [
        BookResponse.model_validate(
            {
                **r,
                "position_count": positions.get(str(r["id"]), 0),
                "child_count": children.get(str(r["id"]), 0),
            }
        )
        for r in rows
    ]
    return BookPage(items=items, page=PageMeta(limit=limit, offset=offset, has_more=has_more))


@books_router.get(
    "/{book_id}",
    response_model=BookResponse,
    responses=error_responses(404),
    summary="Fetch one book",
)
async def read_book(
    book_id: UUID,
    response: Response,
    ctx: AuthContext = Depends(get_auth_context),
    ro: AsyncEngine = Depends(get_app_ro_engine),
) -> BookResponse:
    row = await _books(ro=ro).get(owner_uid=ctx.uid, resource_id=book_id)
    _set_etag(response, row)
    return await _book_response(ro, ctx.uid, row)


@books_router.patch(
    "/{book_id}",
    response_model=BookResponse,
    responses=error_responses(404, 409, 412),
    summary="Update a book (name, parent, currency, description)",
)
async def patch_book(
    *,
    book_id: UUID,
    payload: BookUpdate,
    response: Response,
    ctx: AuthContext = Depends(get_auth_context),
    rw: AsyncEngine = Depends(get_app_rw_engine),
    ro: AsyncEngine = Depends(get_app_ro_engine),
    change_reason: str | None = _REASON,
    if_match: str | None = _IF_MATCH,
) -> BookResponse:
    updates = payload.model_dump(exclude_unset=True)
    if updates.get("parent_book_id") is not None:
        await _check_parent(ro, ctx.uid, book_id=str(book_id), parent_id=updates["parent_book_id"])
    row = await _books(rw, ro).patch(
        owner_uid=ctx.uid,
        resource_id=book_id,
        updates=updates,
        actor_uid=ctx.uid,
        actor_email=ctx.email,
        change_reason=decode_change_reason(change_reason),
        expected_version=_expected_version(if_match),
    )
    _set_etag(response, row)
    return await _book_response(ro, ctx.uid, row)


@books_router.delete(
    "/{book_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    response_class=Response,
    responses=error_responses(404, 409, 412),
    summary="Soft-delete a book",
    description=(
        "Refused with 409 ``book_not_empty`` while the book holds live positions or "
        "sub-books. ``cascade=true`` soft-deletes its positions and every book below it "
        "(and their positions) in the same transaction; each row gets its own "
        "``delete`` version."
    ),
)
async def delete_book(
    *,
    book_id: UUID,
    ctx: AuthContext = Depends(get_auth_context),
    rw: AsyncEngine = Depends(get_app_rw_engine),
    ro: AsyncEngine = Depends(get_app_ro_engine),
    cascade: bool = Query(default=False, description="Also delete positions and sub-books."),
    change_reason: str | None = _REASON,
    if_match: str | None = _IF_MATCH,
) -> Response:
    books = _books(rw, ro)
    reason = decode_change_reason(change_reason)
    expected = _expected_version(if_match)
    existing = await books._fetch_any(owner_uid=ctx.uid, resource_id=book_id)
    if existing is None:
        raise NotFoundError(entity="book", resource_id=str(book_id))
    if existing.get("deleted_at") is not None:
        return Response(status_code=status.HTTP_204_NO_CONTENT)
    bid = str(book_id)
    positions, children = await _book_counts(ro, ctx.uid, [bid])
    n_pos, n_kids = positions.get(bid, 0), children.get(bid, 0)
    if (n_pos or n_kids) and not cascade:
        raise BookNotEmptyError(book_id=bid, positions=n_pos, child_books=n_kids)
    if not (n_pos or n_kids):
        await books.soft_delete(
            owner_uid=ctx.uid,
            resource_id=book_id,
            actor_uid=ctx.uid,
            actor_email=ctx.email,
            change_reason=reason,
            expected_version=expected,
        )
        return Response(status_code=status.HTTP_204_NO_CONTENT)
    positions_repo = _positions(rw, ro)
    actor = {"actor_uid": ctx.uid, "actor_email": ctx.email, "change_reason": reason}
    async with rw.begin() as conn:
        await books._check_expected_version(
            conn, owner_uid=ctx.uid, resource_id=book_id, expected_version=expected
        )
        tree_ids = [bid, *await _descendants(conn, ctx.uid, bid)]
        position_ids = [
            str(r["id"])
            for r in (
                await conn.execute(
                    text(
                        "SELECT id::text AS id FROM app.positions WHERE owner_uid = :uid "
                        "AND deleted_at IS NULL AND book_id::text = ANY(:books)"
                    ),
                    {"uid": ctx.uid, "books": tree_ids},
                )
            ).mappings()
        ]
        await positions_repo.soft_delete_in(
            conn, owner_uid=ctx.uid, resource_ids=position_ids, **actor
        )
        # Children first, the book last (the audit trail reads bottom-up).
        await books.soft_delete_in(
            conn, owner_uid=ctx.uid, resource_ids=list(reversed(tree_ids)), **actor
        )
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@books_router.post(
    "/{book_id}:restore",
    response_model=BookResponse,
    responses=error_responses(404, 409, 412),
    summary="Restore a soft-deleted book (its positions and sub-books stay deleted)",
)
async def restore_book(
    *,
    book_id: UUID,
    response: Response,
    ctx: AuthContext = Depends(get_auth_context),
    rw: AsyncEngine = Depends(get_app_rw_engine),
    ro: AsyncEngine = Depends(get_app_ro_engine),
    change_reason: str | None = _REASON,
    if_match: str | None = _IF_MATCH,
) -> BookResponse:
    row = await _books(rw, ro).restore(
        owner_uid=ctx.uid,
        resource_id=book_id,
        actor_uid=ctx.uid,
        actor_email=ctx.email,
        change_reason=decode_change_reason(change_reason),
        expected_version=_expected_version(if_match),
    )
    _set_etag(response, row)
    return await _book_response(ro, ctx.uid, row)


# ---------------------------------------------------------------------------
# Positions of a book
# ---------------------------------------------------------------------------


_POSITION_SORTS: dict[str, str] = {
    "created_at": "t.created_at",
    "updated_at": "t.updated_at",
    "quantity": "t.quantity",
    "name": "s.display_name",
    "maturity": "s.maturity_date",
    "notional": "s.notional",
    "currency": "s.currency",
    "trade_ref": "s.trade_ref",
    "product_kind": "t.product_kind",
}
_SUMMARY_OUT: tuple[str, ...] = (
    "display_name",
    "trade_ref",
    "external_id",
    "counterparty",
    "currency",
    "notional",
    "start_date",
    "maturity_date",
    "trade_date",
    "summary_line",
)


@books_router.get(
    "/{book_id}/positions",
    response_model=PositionListPage,
    responses=error_responses(404),
    summary="List the positions of a book (oldest first)",
    description=(
        "Paged, oldest first unless ``sort`` (created_at, updated_at, quantity, name, "
        "maturity, notional, currency, trade_ref, product_kind; ``-`` for descending). "
        "Filters: ``q`` (case-insensitive substring of the trade's display name, trade "
        "ref, external id, counterparty, summary line, or the position's external id; a "
        "position, trade or priced-row id finds that position), ``currency``, "
        "``product_kind``; ``include_sub_books=true`` adds the positions of the books "
        "below this one. Each position carries ``trade`` (the trade's list-row "
        "summary). ``page.total`` counts the matching positions."
    ),
)
async def list_book_positions(
    *,
    book_id: UUID,
    ctx: AuthContext = Depends(get_auth_context),
    ro: AsyncEngine = Depends(get_app_ro_engine),
    limit: int = Query(default=200, ge=1, le=1000),
    offset: int = Query(default=0, ge=0),
    q: str | None = Query(default=None, max_length=200, description="Substring search."),
    currency: str | None = Query(default=None, description="The trade's currency (ISO)."),
    product_kind: ProductKind | None = Query(default=None, description="One product table."),
    include_sub_books: bool = Query(default=False, description="Also the books below."),
    sort: str | None = Query(default=None, description="Sort key, '-' for descending."),
) -> PositionListPage:
    scope = await book_scope(ro, ctx.uid, book_id, include_sub_books=include_sub_books)
    if scope is None:
        raise BookNotFoundError(str(book_id))
    order = "t.created_at ASC, t.id ASC"
    if sort is not None and sort.strip():
        key = sort.lstrip("-+").strip()
        if key not in _POSITION_SORTS:
            raise bad_query(
                "sort", f"must be one of {', '.join(_POSITION_SORTS)}, optionally prefixed with '-'"
            )
        order = f"{_POSITION_SORTS[key]} {'DESC' if sort.startswith('-') else 'ASC'}, t.id ASC"
    filters = TradeFilters(currency=normalise_currency(currency))
    clauses, binds = summary_where(filters, alias="s")
    if q is not None and q.strip():
        try:
            qid: UUID | None = UUID(q.strip())
        except ValueError:
            qid = None
        if qid is not None:
            clauses.append(
                "(t.id = CAST(:pqid AS uuid) OR t.trade_id = CAST(:pqid AS uuid) "
                "OR s.priced_row_id = CAST(:pqid AS uuid))"
            )
            binds["pqid"] = str(qid)
        else:
            clauses.append("(s.search_text LIKE :pq OR lower(t.external_id) LIKE :pq)")
            binds["pq"] = like_pattern(q)
    if product_kind is not None:
        clauses.append("t.product_kind = :pkind")
        binds["pkind"] = product_kind
    where = " AND ".join(
        [
            "t.owner_uid = :uid",
            "t.deleted_at IS NULL",
            "t.book_id = ANY(CAST(:books AS uuid[]))",
            *clauses,
        ]
    )
    summary_join = (
        "LEFT JOIN app.trade_summaries AS s "
        "ON s.product_kind = t.product_kind AND s.id = t.trade_id "
        "AND s.owner_uid = t.owner_uid AND s.deleted_at IS NULL "
    )
    # The page's ids are chosen on the positions alone unless a filter or the
    # sort reads the trade summary; the summary is joined for the page only.
    needs_summary = bool(clauses and any("s." in c for c in clauses)) or " s." in f" {order}"
    page_from = "FROM app.positions AS t " + (summary_join if needs_summary else "")
    join = (
        "FROM app.positions AS t " + summary_join + "LEFT JOIN app.books AS b ON b.id = t.book_id "
    )
    columns = ", ".join(
        f"t.{c}::text AS {c}" if c in ("id", "book_id", "trade_id") else f"t.{c}"
        for c in POSITIONS_SPEC.projection_columns
    )
    summary = ", ".join(f"s.{c} AS s_{c}" for c in _SUMMARY_OUT)
    sql = text(
        f"SELECT {columns}, {summary}, b.name AS book_name, "  # noqa: S608 -- allow-lists
        "(SELECT MAX(v.version_no) FROM app.entity_versions AS v "
        "WHERE v.entity_type = 'positions' AND v.entity_id = t.id) AS version "
        f"{join} JOIN (SELECT t.id {page_from} WHERE {where} ORDER BY {order} "
        "LIMIT :limit OFFSET :offset) AS page ON page.id = t.id "
        f"ORDER BY {order}"
    )
    params = {**binds, "uid": ctx.uid, "books": scope, "limit": limit + 1, "offset": offset}
    async with ro.connect() as conn:
        rows = [dict(r) for r in (await conn.execute(sql, params)).mappings().all()]
        has_more = len(rows) > limit
        rows = rows[:limit]
        if offset == 0 and not has_more:
            total = len(rows)
        else:
            count_sql = text(
                f"SELECT count(*) FROM (SELECT 1 {page_from} WHERE {where} LIMIT :cap) AS c"  # noqa: S608
            )
            total = int((await conn.execute(count_sql, {**params, "cap": TOTAL_CAP})).scalar_one())
    items: list[PositionResponse] = []
    for row in rows:
        trade = None
        if row.get("s_display_name") is not None:
            trade = TradeSummaryFields.model_validate({c: row.get(f"s_{c}") for c in _SUMMARY_OUT})
        base = {k: v for k, v in row.items() if not k.startswith("s_")}
        items.append(
            PositionResponse.model_validate(
                {**base, "trade_name": trade.display_name if trade else None, "trade": trade}
            )
        )
    return PositionListPage(
        items=items,
        page=CountedPageMeta(
            limit=limit,
            offset=offset,
            has_more=has_more,
            total=total,
            total_exact=total < TOTAL_CAP,
        ),
    )


async def _missing_trades(
    ro: AsyncEngine, owner_uid: str, refs: list[tuple[str, str]]
) -> list[dict[str, Any]]:
    by_kind: dict[str, set[str]] = defaultdict(set)
    for kind, trade in refs:
        by_kind[kind].add(trade)
    found: set[tuple[str, str]] = set()
    async with ro.connect() as conn:
        for kind, ids in by_kind.items():
            spec = PRODUCT_KINDS[kind][0]
            result = await conn.execute(
                text(
                    f"SELECT id::text AS id FROM app.{spec.table} "  # noqa: S608 -- allow-list
                    "WHERE owner_uid = :uid AND deleted_at IS NULL AND id::text = ANY(:ids)"
                ),
                {"uid": owner_uid, "ids": sorted(ids)},
            )
            found.update((kind, str(r["id"])) for r in result.mappings())
    return [
        {"index": i, "product_kind": kind, "trade_id": trade}
        for i, (kind, trade) in enumerate(refs)
        if (kind, trade) not in found
    ]


@books_router.post(
    "/{book_id}/positions",
    status_code=status.HTTP_201_CREATED,
    response_model=PositionPage,
    responses=error_responses(404, 409),
    summary="Add positions to a book (all or none)",
    description=(
        "Body ``{positions: [{product_kind, trade_id, quantity?, external_id?, note?}]}``. "
        "Every trade must be a live trade of the caller (404 ``trade_not_found`` lists the "
        "missing ones); a trade already held by the book, or listed twice, is refused (409 "
        "``position_exists``). Nothing is added unless every position is valid. Returns "
        "the created positions."
    ),
)
async def add_book_positions(
    *,
    book_id: UUID,
    payload: PositionsAdd,
    ctx: AuthContext = Depends(get_auth_context),
    rw: AsyncEngine = Depends(get_app_rw_engine),
    ro: AsyncEngine = Depends(get_app_ro_engine),
    change_reason: str | None = _REASON,
) -> PositionPage:
    await _live_book(ro, ctx.uid, book_id)
    refs = [(str(p.product_kind), str(p.trade_id)) for p in payload.positions]
    missing = await _missing_trades(ro, ctx.uid, refs)
    if missing:
        raise TradeNotFoundError(missing)
    seen: set[tuple[str, str]] = set()
    duplicates: list[dict[str, Any]] = []
    for i, ref in enumerate(refs):
        if ref in seen:
            duplicates.append({"index": i, "product_kind": ref[0], "trade_id": ref[1]})
        seen.add(ref)
    async with ro.connect() as conn:
        held = (
            await conn.execute(
                text(
                    "SELECT id::text AS id, product_kind, trade_id::text AS trade_id "
                    "FROM app.positions WHERE owner_uid = :uid AND deleted_at IS NULL "
                    "AND book_id = CAST(:book AS uuid)"
                ),
                {"uid": ctx.uid, "book": str(book_id)},
            )
        ).mappings()
        existing = {(str(r["product_kind"]), str(r["trade_id"])): str(r["id"]) for r in held}
    duplicates += [
        {"index": i, "product_kind": k, "trade_id": t, "position_id": existing[(k, t)]}
        for i, (k, t) in enumerate(refs)
        if (k, t) in existing
    ]
    if duplicates:
        raise PositionExistsError(duplicates)
    values = [
        {
            "book_id": str(book_id),
            "product_kind": p.product_kind,
            "trade_id": str(p.trade_id),
            "quantity": float(p.quantity),
            "external_id": p.external_id,
            "note": p.note,
        }
        for p in payload.positions
    ]
    try:
        rows = await _positions(rw, ro).create_many(
            owner_uid=ctx.uid,
            values_list=values,
            actor_uid=ctx.uid,
            actor_email=ctx.email,
            change_reason=payload.change_reason or decode_change_reason(change_reason),
        )
    except IntegrityError as exc:
        if "uq_positions_book_trade_active" in str(exc.orig if exc.orig is not None else exc):
            raise PositionExistsError(
                [{"product_kind": k, "trade_id": t} for k, t in refs]
            ) from exc
        raise
    items = await _decorate_positions(ro, ctx.uid, rows)
    return PositionPage(items=items, page=PageMeta(limit=len(items), offset=0, has_more=False))


@books_router.post(
    "/{book_id}/positions:remove",
    response_model=PositionsRemoved,
    responses=error_responses(404),
    summary="Remove positions from a book (soft delete, all in one transaction)",
)
async def remove_book_positions(
    *,
    book_id: UUID,
    payload: PositionsRemove,
    ctx: AuthContext = Depends(get_auth_context),
    rw: AsyncEngine = Depends(get_app_rw_engine),
    ro: AsyncEngine = Depends(get_app_ro_engine),
    change_reason: str | None = _REASON,
) -> PositionsRemoved:
    await _live_book(ro, ctx.uid, book_id)
    async with rw.begin() as conn:
        in_book = [
            str(r["id"])
            for r in (
                await conn.execute(
                    text(
                        "SELECT id::text AS id FROM app.positions WHERE owner_uid = :uid "
                        "AND deleted_at IS NULL AND book_id = CAST(:book AS uuid) "
                        "AND id::text = ANY(:ids)"
                    ),
                    {
                        "uid": ctx.uid,
                        "book": str(book_id),
                        "ids": [str(p) for p in payload.position_ids],
                    },
                )
            ).mappings()
        ]
        deleted = await _positions(rw, ro).soft_delete_in(
            conn,
            owner_uid=ctx.uid,
            resource_ids=in_book,
            actor_uid=ctx.uid,
            actor_email=ctx.email,
            change_reason=decode_change_reason(change_reason),
        )
    return PositionsRemoved(
        removed=len(deleted), position_ids=[UUID(str(r["id"])) for r in deleted]
    )


# ---------------------------------------------------------------------------
# One position
# ---------------------------------------------------------------------------


async def _position_response(
    ro: AsyncEngine, owner_uid: str, row: dict[str, Any]
) -> PositionResponse:
    return (await _decorate_positions(ro, owner_uid, [row]))[0]


@positions_router.get(
    "/{position_id}",
    response_model=PositionResponse,
    responses=error_responses(404),
    summary="Fetch one position",
)
async def read_position(
    position_id: UUID,
    response: Response,
    ctx: AuthContext = Depends(get_auth_context),
    ro: AsyncEngine = Depends(get_app_ro_engine),
) -> PositionResponse:
    row = await _positions(ro=ro).get(owner_uid=ctx.uid, resource_id=position_id)
    _set_etag(response, row)
    return await _position_response(ro, ctx.uid, row)


@positions_router.patch(
    "/{position_id}",
    response_model=PositionResponse,
    responses=error_responses(404, 412),
    summary="Update a position (quantity, external id, note)",
)
async def patch_position(
    *,
    position_id: UUID,
    payload: PositionUpdate,
    response: Response,
    ctx: AuthContext = Depends(get_auth_context),
    rw: AsyncEngine = Depends(get_app_rw_engine),
    ro: AsyncEngine = Depends(get_app_ro_engine),
    change_reason: str | None = _REASON,
    if_match: str | None = _IF_MATCH,
) -> PositionResponse:
    row = await _positions(rw, ro).patch(
        owner_uid=ctx.uid,
        resource_id=position_id,
        updates=payload.model_dump(exclude_unset=True),
        actor_uid=ctx.uid,
        actor_email=ctx.email,
        change_reason=decode_change_reason(change_reason),
        expected_version=_expected_version(if_match),
    )
    _set_etag(response, row)
    return await _position_response(ro, ctx.uid, row)


@positions_router.delete(
    "/{position_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    response_class=Response,
    responses=error_responses(404, 412),
    summary="Remove a position (soft delete; idempotent)",
)
async def delete_position(
    *,
    position_id: UUID,
    ctx: AuthContext = Depends(get_auth_context),
    rw: AsyncEngine = Depends(get_app_rw_engine),
    ro: AsyncEngine = Depends(get_app_ro_engine),
    change_reason: str | None = _REASON,
    if_match: str | None = _IF_MATCH,
) -> Response:
    await _positions(rw, ro).soft_delete(
        owner_uid=ctx.uid,
        resource_id=position_id,
        actor_uid=ctx.uid,
        actor_email=ctx.email,
        change_reason=decode_change_reason(change_reason),
        expected_version=_expected_version(if_match),
    )
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@positions_router.post(
    "/{position_id}:restore",
    response_model=PositionResponse,
    responses=error_responses(404, 409, 412),
    summary="Restore a removed position",
)
async def restore_position(
    *,
    position_id: UUID,
    response: Response,
    ctx: AuthContext = Depends(get_auth_context),
    rw: AsyncEngine = Depends(get_app_rw_engine),
    ro: AsyncEngine = Depends(get_app_ro_engine),
    change_reason: str | None = _REASON,
    if_match: str | None = _IF_MATCH,
) -> PositionResponse:
    try:
        row = await _positions(rw, ro).restore(
            owner_uid=ctx.uid,
            resource_id=position_id,
            actor_uid=ctx.uid,
            actor_email=ctx.email,
            change_reason=decode_change_reason(change_reason),
            expected_version=_expected_version(if_match),
        )
    except IntegrityError as exc:
        stored = await _positions(ro=ro)._fetch_any(owner_uid=ctx.uid, resource_id=position_id)
        raise PositionExistsError(
            [
                {
                    "position_id": str(position_id),
                    "product_kind": (stored or {}).get("product_kind"),
                    "trade_id": str((stored or {}).get("trade_id")),
                }
            ]
        ) from exc
    _set_etag(response, row)
    return await _position_response(ro, ctx.uid, row)


# ---------------------------------------------------------------------------
# Audit trail + dependents (books and positions)
# ---------------------------------------------------------------------------


def _add_audit_routes(router: APIRouter, repo_for: Any, entity: str) -> None:  # noqa: ANN401
    @router.get(
        "/{resource_id}/versions",
        response_model=EntityVersionList,
        responses=error_responses(404),
        summary=f"List the version history of a {entity}",
    )
    async def _versions(
        resource_id: UUID,
        ctx: AuthContext = Depends(get_auth_context),
        ro: AsyncEngine = Depends(get_app_ro_engine),
    ) -> EntityVersionList:
        rows = await repo_for(ro=ro).list_versions(owner_uid=ctx.uid, resource_id=resource_id)
        return EntityVersionList(items=[EntityVersionSummary.model_validate(r) for r in rows])

    @router.get(
        "/{resource_id}/versions/{version_no}",
        response_model=EntityVersionDetail,
        responses=error_responses(404),
        summary=f"Fetch one version of a {entity} (with full snapshot)",
    )
    async def _version(
        resource_id: UUID,
        version_no: int,
        ctx: AuthContext = Depends(get_auth_context),
        ro: AsyncEngine = Depends(get_app_ro_engine),
    ) -> EntityVersionDetail:
        row = await repo_for(ro=ro).get_version(
            owner_uid=ctx.uid, resource_id=resource_id, version_no=version_no
        )
        return EntityVersionDetail.model_validate(row)

    @router.get(
        "/{resource_id}/dependents",
        response_model=DependentList,
        responses=error_responses(404),
        summary=f"List the live entities that reference a {entity}",
    )
    async def _dependents(
        resource_id: UUID,
        ctx: AuthContext = Depends(get_auth_context),
        ro: AsyncEngine = Depends(get_app_ro_engine),
    ) -> DependentList:
        repo = repo_for(ro=ro)
        row = await repo.get(owner_uid=ctx.uid, resource_id=resource_id)
        items = await find_dependents(engine=ro, owner_uid=ctx.uid, spec=repo.spec, row=row)
        return DependentList(items=[Dependent.model_validate(i) for i in items])


_add_audit_routes(books_router, _books, "book")
_add_audit_routes(positions_router, _positions, "position")


# ---------------------------------------------------------------------------
# The positions holding a trade
# ---------------------------------------------------------------------------


def _add_trade_positions_route(kind: str, path: str) -> None:
    @trade_positions_router.get(
        f"{path}/{{trade_id}}/positions",
        response_model=PositionPage,
        responses=error_responses(404),
        summary=f"List the positions holding a {kind} trade",
        name=f"list_{kind}_positions",
    )
    async def _list(
        trade_id: UUID,
        ctx: AuthContext = Depends(get_auth_context),
        ro: AsyncEngine = Depends(get_app_ro_engine),
        limit: int = Query(default=200, ge=1, le=1000),
        offset: int = Query(default=0, ge=0),
    ) -> PositionPage:
        spec = PRODUCT_KINDS[kind][0]
        await CrudRepository(spec, ro_engine=ro).get(owner_uid=ctx.uid, resource_id=trade_id)
        return await _list_positions(
            ro,
            ctx.uid,
            where="t.product_kind = :kind AND t.trade_id = CAST(:trade AS uuid)",
            binds={"kind": kind, "trade": str(trade_id)},
            limit=limit,
            offset=offset,
        )


for _kind, (_spec, _path) in PRODUCT_KINDS.items():
    _add_trade_positions_route(_kind, _path)


__all__ = ["books_router", "positions_router", "trade_positions_router"]
