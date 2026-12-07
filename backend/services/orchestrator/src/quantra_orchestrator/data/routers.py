"""FastAPI router factories for the data layer.

``build_crud_router`` turns an ``EntitySpec`` + (Create / Update /
Response) Pydantic triple into the standard entity endpoints (create /
list / read / patch / soft-delete / restore / versions / dependents).
Every named entity with a generic router shares this builder.

``build_immutable_router`` covers ``pricing_history`` (list + get only).

All endpoints unconditionally call ``Depends(get_auth_context)`` and
forward the resolved ``owner_uid`` into the repository — there is no
"list all entities, any owner" path on this surface.

Note: this module deliberately omits ``from __future__ import annotations``.
FastAPI / pydantic v2 need the Pydantic class objects bound to the
parameter-annotation names at function-definition time so that
``payload: create_cls`` resolves to the concrete request model rather
than the literal string ``'create_cls'``. With PEP-563 deferred
evaluation enabled, the closure-captured names are unreachable to the
introspection code (it would have to walk the function's free
variables, which neither library does). The annotations the file does
use (``list[X]``, ``dict[X, Y]``, ``X | Y``) all work natively in
Python 3.12 without the future import.
"""

import contextlib
import re
import urllib.parse
from collections.abc import Awaitable, Callable
from datetime import date
from typing import Any, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request, Response, status
from pydantic import BaseModel, ConfigDict, Field
from pydantic import create_model as pydantic_create_model
from sqlalchemy.ext.asyncio import AsyncEngine

from quantra_common.auth.context import AuthContext
from quantra_orchestrator.auth.dependencies import get_auth_context
from quantra_orchestrator.data.dependents import find_dependents
from quantra_orchestrator.data.engines import (
    get_app_ro_engine,
    get_app_rw_engine,
)
from quantra_orchestrator.data.errors import InUseError
from quantra_orchestrator.data.repository import (
    CrudRepository,
    EntitySpec,
    ImmutableRepository,
    parse_if_match,
)
from quantra_orchestrator.data.schemas import (
    CountedPageMeta,
    Dependent,
    DependentList,
    EntityVersionDetail,
    EntityVersionList,
    EntityVersionSummary,
    PageMeta,
)
from quantra_orchestrator.data.trade_lists import (
    TOTAL_CAP,
    TradeFilters,
    book_scope,
    books_of_trades,
    normalise_currency,
    parse_trade_sort,
    trade_where,
)
from quantra_orchestrator.data.validators import MAX_CHANGE_REASON_LENGTH, ChangeReason
from quantra_orchestrator.schemas import error_responses

# Pagination caps. ``DEFAULT_LIMIT`` keeps a fresh list call
# under a single TCP packet's worth of JSON for the typical entity
# size; ``MAX_LIMIT`` is a hard wall to prevent unbounded scans.
DEFAULT_LIMIT: int = 50
MAX_LIMIT: int = 200


# ---------------------------------------------------------------------------
# Common helpers
# ---------------------------------------------------------------------------


def _common_responses() -> dict[int | str, dict[str, Any]]:
    """Document the error responses every protected route emits."""

    return error_responses(401, 422, 503)


_CHANGE_REASON_DESCRIPTION: str = (
    "Optional human-readable reason for this change, recorded immutably in "
    "the entity's audit trail (``GET .../{resource_id}/versions``). Non-ASCII "
    "text must be percent-encoded (UTF-8), optionally prefixed ``UTF-8''``; "
    "a JSON body may carry ``change_reason`` instead. At most "
    f"{MAX_CHANGE_REASON_LENGTH} characters."
)

_IF_MATCH_DESCRIPTION: str = (
    "Optimistic concurrency: the ``version`` (or ``ETag``) the client last "
    "read. The write is refused with 412 ``version_mismatch`` when the entity "
    "has a newer version. Omit (or ``*``) to write unconditionally."
)

_SORT_FIELDS: tuple[str, ...] = ("name", "created_at", "updated_at")

# JSON columns holding arrays (a ``fields=summary`` list fills them with ``[]``).
_ARRAY_JSON_COLUMNS: frozenset[str] = frozenset(
    {"points", "settlement_calendars", "average_quotes", "pricing_holidays", "fixings"}
)


def decode_change_reason(raw: str | None) -> str | None:
    """Decode an ``X-Change-Reason`` header value; enforce the length cap.

    HTTP header values travel as Latin-1. Clients send non-ASCII reasons
    percent-encoded UTF-8 (optionally with the RFC 8187 ``UTF-8''`` prefix);
    a raw UTF-8 value (what curl sends) is repaired from its Latin-1
    decoding. Blank means "no reason". Over-long values are a 422.
    """

    if raw is None:
        return None
    value = raw
    if value[:7].upper() == "UTF-8''":
        try:
            value = urllib.parse.unquote(value[7:], encoding="utf-8", errors="strict")
        except UnicodeDecodeError as exc:
            raise _bad_input("X-Change-Reason", "is not valid percent-encoded UTF-8") from exc
    else:
        with contextlib.suppress(UnicodeEncodeError, UnicodeDecodeError):
            value = value.encode("latin-1").decode("utf-8")
        if re.search(r"%[0-9A-Fa-f]{2}", value):
            with contextlib.suppress(UnicodeDecodeError):
                value = urllib.parse.unquote(value, encoding="utf-8", errors="strict")
    value = value.strip()
    if not value:
        return None
    if "\x00" in value:
        raise _bad_input("X-Change-Reason", "must not contain the NUL character")
    if len(value) > MAX_CHANGE_REASON_LENGTH:
        raise _bad_input(
            "X-Change-Reason", f"must be at most {MAX_CHANGE_REASON_LENGTH} characters"
        )
    return value


def _bad_input(field_name: str, message: str) -> HTTPException:
    exc = HTTPException(status_code=422, detail=f"{field_name} {message}.")
    exc.code = "validation_error"  # type: ignore[attr-defined]
    exc.details = [{"loc": ["header", field_name], "msg": message}]  # type: ignore[attr-defined]
    return exc


def _expected_version(if_match: str | None) -> int | None:
    try:
        return parse_if_match(if_match)
    except ValueError as exc:
        raise _bad_input("If-Match", str(exc)) from exc


def _pop_body_reason(values: dict[str, Any]) -> str | None:
    reason = values.pop("change_reason", None)
    return reason if isinstance(reason, str) and reason else None


def _set_etag(response: Response, row: dict[str, Any]) -> None:
    version = row.get("version")
    if isinstance(version, int):
        response.headers["ETag"] = f'"{version}"'


def _parse_sort(sort: str | None) -> tuple[str, bool] | None:
    if sort is None:
        return None
    descending = sort.startswith("-")
    column = sort.lstrip("-+")
    if column not in _SORT_FIELDS:
        raise _bad_input(
            "sort",
            f"must be one of {', '.join(_SORT_FIELDS)}, optionally prefixed with '-'",
        )
    return column, descending


def with_change_reason(model: type[BaseModel]) -> type[BaseModel]:
    """``model`` plus an optional ``change_reason`` body field (audit only, not stored)."""

    if "change_reason" in model.model_fields:
        return model
    return pydantic_create_model(
        model.__name__,
        __base__=model,
        change_reason=(
            ChangeReason,
            Field(
                default=None,
                description=(
                    "Optional reason for this change, recorded in the audit trail "
                    "(same as the X-Change-Reason header; the body wins)."
                ),
            ),
        ),
    )


def _make_page_model(
    item_model: type[BaseModel],
    summary_model: type[BaseModel] | None = None,
    *,
    counted: bool = False,
) -> type[BaseModel]:
    """Build a concrete ``ListPage[X]`` subclass.

    pydantic v2's PEP-695 generic ``class ListPage[T]`` confuses FastAPI's
    response-model evaluator when ``T`` is a local function parameter
    (the forward-ref's enclosing scope no longer has ``T`` bound). We
    sidestep that by minting a concrete model per entity instead — same
    JSON shape, no generic resolution at request time.
    """

    item: Any = item_model if summary_model is None else item_model | summary_model
    return pydantic_create_model(
        f"ListPage_{item_model.__name__}",
        __config__=ConfigDict(extra="forbid"),
        items=(list[item], Field(default_factory=list)),
        page=(CountedPageMeta if counted else PageMeta, ...),
    )


PatchHook = Callable[[dict[str, Any], dict[str, Any]], dict[str, Any]]
"""``(updates, stored_row) -> updates``: adjust a PATCH using the stored row."""

WriteCheck = Callable[[dict[str, Any], Request], Awaitable[None]]
"""``(values, request)``: refuse a create / PATCH (raise a typed HTTPException).

Called with the create values, or the PATCH updates, before anything is written.
"""


# ---------------------------------------------------------------------------
# Named-entity (standard template) factory
# ---------------------------------------------------------------------------


def build_crud_router(  # noqa: PLR0915 -- one closure per route
    *,
    spec: EntitySpec,
    prefix: str,
    tag: str,
    create_model: type[BaseModel],
    update_model: type[BaseModel],
    response_model: type[BaseModel],
    patch_hook: PatchHook | None = None,
    summary_model: type[BaseModel] | None = None,
    write_check: WriteCheck | None = None,
) -> APIRouter:
    """Build the CRUD router for one named entity.

    Routes: create, list, read, patch, soft-delete, ``:restore``,
    ``/versions``, ``/versions/{n}``, ``/dependents``. All routes:

    * Require auth (``Depends(get_auth_context)``).
    * Scope every query to ``ctx.uid`` — there is no path that lists or
      reads rows owned by a different user.
    * Translate ``NotFoundError`` / ``NameConflictError`` /
      ``VersionMismatchError`` into the error envelope via the shared
      HTTPException handler.

    Single-entity responses carry ``version`` and an ``ETag``; PATCH,
    DELETE and ``:restore`` honour ``If-Match`` (412 on a stale version).
    """

    router = APIRouter(prefix=prefix, tags=[tag], responses=_common_responses())
    page_model = _make_page_model(
        response_model, summary_model, counted=spec.trade_kind is not None
    )
    # FastAPI inspects the function's type annotations at registration
    # time; binding the model classes to local names with these aliases
    # is what makes the forward refs resolve in the closure's scope.
    create_cls = with_change_reason(create_model)
    update_cls = with_change_reason(update_model)

    @router.post(
        "",
        status_code=status.HTTP_201_CREATED,
        response_model=response_model,
        responses=error_responses(409, 413),
        summary=f"Create a {spec.entity}",
    )
    async def _create(
        *,
        payload: create_cls,  # type: ignore[valid-type]
        response: Response,
        request: Request,
        ctx: AuthContext = Depends(get_auth_context),
        rw_engine: AsyncEngine = Depends(get_app_rw_engine),
        ro_engine: AsyncEngine = Depends(get_app_ro_engine),
        change_reason: str | None = Header(
            default=None, alias="X-Change-Reason", description=_CHANGE_REASON_DESCRIPTION
        ),
    ) -> Any:  # noqa: ANN401 -- response_model handles serialisation
        repo = CrudRepository(spec, rw_engine=rw_engine, ro_engine=ro_engine)
        values = payload.model_dump()  # type: ignore[attr-defined]
        reason = _pop_body_reason(values) or decode_change_reason(change_reason)
        if write_check is not None:
            await write_check(values, request)
        row = await repo.create(
            owner_uid=ctx.uid,
            values=values,
            actor_uid=ctx.uid,
            actor_email=ctx.email,
            change_reason=reason,
        )
        _set_etag(response, row)
        return response_model.model_validate(row)

    if spec.trade_kind is not None:
        _register_trade_list(
            router,
            spec=spec,
            response_model=response_model,
            page_model=page_model,
            summary_model=summary_model,
        )
    else:
        _register_list(
            router,
            spec=spec,
            response_model=response_model,
            page_model=page_model,
            summary_model=summary_model,
        )

    @router.get(
        "/{resource_id}",
        response_model=response_model,
        responses=error_responses(404),
        summary=f"Fetch one {spec.entity}",
    )
    async def _read(
        resource_id: UUID,
        response: Response,
        ctx: AuthContext = Depends(get_auth_context),
        ro_engine: AsyncEngine = Depends(get_app_ro_engine),
    ) -> Any:  # noqa: ANN401
        repo = CrudRepository(spec, ro_engine=ro_engine)
        row = await repo.get(owner_uid=ctx.uid, resource_id=resource_id)
        _set_etag(response, row)
        return response_model.model_validate(row)

    @router.patch(
        "/{resource_id}",
        response_model=response_model,
        responses=error_responses(404, 409, 412, 413),
        summary=f"Partial update of a {spec.entity}",
    )
    async def _patch(
        *,
        resource_id: UUID,
        payload: update_cls,  # type: ignore[valid-type]
        response: Response,
        request: Request,
        ctx: AuthContext = Depends(get_auth_context),
        rw_engine: AsyncEngine = Depends(get_app_rw_engine),
        ro_engine: AsyncEngine = Depends(get_app_ro_engine),
        change_reason: str | None = Header(
            default=None, alias="X-Change-Reason", description=_CHANGE_REASON_DESCRIPTION
        ),
        if_match: str | None = Header(
            default=None, alias="If-Match", description=_IF_MATCH_DESCRIPTION
        ),
    ) -> Any:  # noqa: ANN401
        repo = CrudRepository(spec, rw_engine=rw_engine, ro_engine=ro_engine)
        updates = payload.model_dump(exclude_unset=True)  # type: ignore[attr-defined]
        reason = _pop_body_reason(updates) or decode_change_reason(change_reason)
        expected = _expected_version(if_match)
        if write_check is not None and updates:
            await write_check(updates, request)
        if patch_hook is not None and updates:
            stored = await repo.get(owner_uid=ctx.uid, resource_id=resource_id)
            updates = patch_hook(updates, stored)
        row = await repo.patch(
            owner_uid=ctx.uid,
            resource_id=resource_id,
            updates=updates,
            actor_uid=ctx.uid,
            actor_email=ctx.email,
            change_reason=reason,
            expected_version=expected,
        )
        _set_etag(response, row)
        return response_model.model_validate(row)

    @router.delete(
        "/{resource_id}",
        status_code=status.HTTP_204_NO_CONTENT,
        response_class=Response,
        responses=error_responses(404, 409, 412),
        summary=f"Soft-delete a {spec.entity}",
        description=(
            "Soft delete (reversible with ``:restore``; idempotent). With "
            "``if_unused=true`` the delete is refused with 409 ``in_use`` while "
            "other live entities reference this one (``details`` lists them; "
            "``GET .../dependents`` shows the same list without deleting)."
        ),
    )
    async def _delete(
        *,
        resource_id: UUID,
        ctx: AuthContext = Depends(get_auth_context),
        rw_engine: AsyncEngine = Depends(get_app_rw_engine),
        ro_engine: AsyncEngine = Depends(get_app_ro_engine),
        change_reason: str | None = Header(
            default=None, alias="X-Change-Reason", description=_CHANGE_REASON_DESCRIPTION
        ),
        if_match: str | None = Header(
            default=None, alias="If-Match", description=_IF_MATCH_DESCRIPTION
        ),
        if_unused: bool = Query(
            default=False, description="Refuse (409 in_use) when other entities use it."
        ),
    ) -> Response:
        repo = CrudRepository(spec, rw_engine=rw_engine, ro_engine=ro_engine)
        reason = decode_change_reason(change_reason)
        expected = _expected_version(if_match)
        if if_unused:
            row = await repo.get(owner_uid=ctx.uid, resource_id=resource_id)
            dependents = await find_dependents(
                engine=ro_engine, owner_uid=ctx.uid, spec=spec, row=row
            )
            if dependents:
                raise InUseError(entity=spec.entity, dependents=dependents)
        await repo.soft_delete(
            owner_uid=ctx.uid,
            resource_id=resource_id,
            actor_uid=ctx.uid,
            actor_email=ctx.email,
            change_reason=reason,
            expected_version=expected,
        )
        return Response(status_code=status.HTTP_204_NO_CONTENT)

    @router.post(
        "/{resource_id}:restore",
        response_model=response_model,
        responses=error_responses(404, 409, 412),
        summary=f"Restore a soft-deleted {spec.entity}",
    )
    async def _restore(
        *,
        resource_id: UUID,
        response: Response,
        ctx: AuthContext = Depends(get_auth_context),
        rw_engine: AsyncEngine = Depends(get_app_rw_engine),
        ro_engine: AsyncEngine = Depends(get_app_ro_engine),
        change_reason: str | None = Header(
            default=None, alias="X-Change-Reason", description=_CHANGE_REASON_DESCRIPTION
        ),
        if_match: str | None = Header(
            default=None, alias="If-Match", description=_IF_MATCH_DESCRIPTION
        ),
    ) -> Any:  # noqa: ANN401
        repo = CrudRepository(spec, rw_engine=rw_engine, ro_engine=ro_engine)
        row = await repo.restore(
            owner_uid=ctx.uid,
            resource_id=resource_id,
            actor_uid=ctx.uid,
            actor_email=ctx.email,
            change_reason=decode_change_reason(change_reason),
            expected_version=_expected_version(if_match),
        )
        _set_etag(response, row)
        return response_model.model_validate(row)

    @router.get(
        "/{resource_id}/dependents",
        response_model=DependentList,
        responses=error_responses(404),
        summary=f"List the live entities that reference a {spec.entity}",
        description=(
            "Other live entities of the caller whose stored content references "
            "this one by id (and, for an index, by name). Use before a delete to "
            "warn that something is in use."
        ),
    )
    async def _dependents(
        resource_id: UUID,
        ctx: AuthContext = Depends(get_auth_context),
        ro_engine: AsyncEngine = Depends(get_app_ro_engine),
    ) -> Any:  # noqa: ANN401
        repo = CrudRepository(spec, ro_engine=ro_engine)
        row = await repo.get(owner_uid=ctx.uid, resource_id=resource_id)
        items = await find_dependents(engine=ro_engine, owner_uid=ctx.uid, spec=spec, row=row)
        return DependentList(items=[Dependent.model_validate(item) for item in items])

    # Audit trail (append-only ``app.entity_versions``) -----------------------

    @router.get(
        "/{resource_id}/versions",
        response_model=EntityVersionList,
        responses=error_responses(404),
        summary=f"List the version history of a {spec.entity}",
        description=(
            "Full amendment history of the entity, newest first: who "
            "changed it, when, what kind of change (create / amend / "
            "delete / restore), and the optional change reason "
            "supplied with the write. Snapshots are fetched per version "
            "via ``GET .../versions/{version_no}``. Soft-deleted "
            "entities still list their history."
        ),
    )
    async def _list_versions(
        resource_id: UUID,
        ctx: AuthContext = Depends(get_auth_context),
        ro_engine: AsyncEngine = Depends(get_app_ro_engine),
    ) -> Any:  # noqa: ANN401
        repo = CrudRepository(spec, ro_engine=ro_engine)
        rows = await repo.list_versions(owner_uid=ctx.uid, resource_id=resource_id)
        return EntityVersionList(items=[EntityVersionSummary.model_validate(row) for row in rows])

    @router.get(
        "/{resource_id}/versions/{version_no}",
        response_model=EntityVersionDetail,
        responses=error_responses(404),
        summary=f"Fetch one version of a {spec.entity} (with full snapshot)",
        description=(
            "Returns the version's metadata plus ``payload`` — the full "
            "row snapshot after the change (for deletes: the row state "
            "at deletion). Diffs between versions are computed client-"
            "side."
        ),
    )
    async def _get_version(
        resource_id: UUID,
        version_no: int,
        ctx: AuthContext = Depends(get_auth_context),
        ro_engine: AsyncEngine = Depends(get_app_ro_engine),
    ) -> Any:  # noqa: ANN401
        repo = CrudRepository(spec, ro_engine=ro_engine)
        row = await repo.get_version(
            owner_uid=ctx.uid, resource_id=resource_id, version_no=version_no
        )
        return EntityVersionDetail.model_validate(row)

    return router


def _register_list(
    router: APIRouter,
    *,
    spec: EntitySpec,
    response_model: type[BaseModel],
    page_model: type[BaseModel],
    summary_model: type[BaseModel] | None,
) -> None:
    """``GET ""``: the paged list of a named entity (newest first, ``sort``, ``deleted``)."""

    is_product = spec.wrapper_graph_cascade
    list_description = (
        "Rows owned by the caller, newest first unless ``sort`` says otherwise. "
        "``deleted=include`` adds soft-deleted rows and ``deleted=only`` lists "
        "just them (the candidates for ``:restore``); ``fields=summary`` "
        "leaves the JSON columns out."
    )
    if is_product:
        list_description += (
            " Saved trades from the portal are stored as a wrapper row plus a "
            "save-graph row; by default the list holds one row per trade (the "
            "save-graph row a wrapper points at is left out). "
            "``include_graph_rows=true`` lists both."
        )

    @router.get(
        "",
        response_model=page_model,
        summary=f"List {spec.entity} rows owned by the caller",
        description=list_description,
    )
    async def _list(
        *,
        ctx: AuthContext = Depends(get_auth_context),
        ro_engine: AsyncEngine = Depends(get_app_ro_engine),
        limit: int = Query(default=DEFAULT_LIMIT, ge=1, le=MAX_LIMIT),
        offset: int = Query(default=0, ge=0),
        deleted: Literal["exclude", "include", "only"] = Query(
            default="exclude",
            description="Soft-deleted rows: exclude (default), include, or only.",
        ),
        include_deleted: bool = Query(
            default=False, description="Shorthand for ``deleted=include``."
        ),
        sort: str | None = Query(
            default=None,
            description="name, created_at or updated_at; prefix with '-' for descending.",
        ),
        fields: Literal["full", "summary"] = Query(
            default="full", description="summary = leave the JSON columns out."
        ),
        include_graph_rows: bool = Query(
            default=False,
            description="Product tables: also list the save-graph rows of portal saves.",
        ),
        q: str | None = Query(
            default=None,
            max_length=200,
            description="Case-insensitive substring of the name, or the row's id.",
        ),
    ) -> Any:  # noqa: ANN401
        repo = CrudRepository(spec, ro_engine=ro_engine)
        where, where_binds = name_query(q, has_name="name" in spec.projection_columns)
        visibility = "include" if include_deleted and deleted == "exclude" else deleted
        columns = (
            tuple(c for c in spec.projection_columns if c not in spec.jsonb_columns)
            if fields == "summary"
            else None
        )
        rows = await repo.list(
            owner_uid=ctx.uid,
            limit=limit + 1,
            offset=offset,
            deleted=visibility,
            order_by=_parse_sort(sort),
            columns=columns,
            hide_linked_graph_rows=is_product and not include_graph_rows,
            where=where,
            where_binds=where_binds,
        )
        has_more = len(rows) > limit
        rows = rows[:limit]
        item_model = response_model
        if columns is not None and summary_model is not None:
            # Summaries of an entity whose JSON columns are typed: the
            # summary model has no JSON fields at all.
            item_model = summary_model
        elif columns is not None:
            # Summaries: JSON columns are absent; fill the response model's
            # required JSON fields with empty containers of the right type.
            for row in rows:
                for col in spec.jsonb_columns:
                    row.setdefault(col, [] if col in _ARRAY_JSON_COLUMNS else {})
        items = [item_model.model_validate(row) for row in rows]
        page = PageMeta(limit=limit, offset=offset, has_more=has_more)
        return page_model(items=items, page=page)


def name_query(q: str | None, *, has_name: bool) -> tuple[tuple[str, ...], dict[str, Any]]:
    """``q`` of an entity list: a name substring (case-insensitive) or the row's id."""

    text_q = (q or "").strip()
    if not text_q:
        return (), {}
    escaped = text_q.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    if not has_name:
        return ("t.id::text = :q_exact",), {"q_exact": text_q.lower()}
    return ("(t.name ILIKE :q_like ESCAPE '\\' OR t.id::text = :q_exact)",), {
        "q_like": f"%{escaped}%",
        "q_exact": text_q.lower(),
    }


_TRADE_LIST_DESCRIPTION: str = (
    "The caller's trades, one row per trade, newest first unless ``sort`` says "
    "otherwise, with filters for a list of tens of thousands of rows: ``q`` "
    "(case-insensitive substring of the display name, trade ref, external id, "
    "counterparty, ISIN / CUSIP), ``book_id`` (trades with a live position in that "
    "book; ``include_sub_books=true`` adds the books below it), ``currency``, "
    "``maturity_from`` / ``maturity_to`` and ``created_from`` / ``created_to`` "
    "(inclusive dates). ``sort``: name, created_at, updated_at, maturity, notional, "
    "currency, trade_ref or trade_date, ``-`` for descending. ``page.total`` counts "
    "the matching rows (exact up to 100,000). Every row carries the trade summary "
    "(``display_name``, ``trade_ref``, ``external_id``, ``counterparty``, "
    "``currency``, ``notional``, ``start_date``, ``maturity_date``, ``trade_date``) "
    "and ``books``; ``fields=summary`` leaves the trade JSON out (``request`` is "
    "``{}``; a commodity swap keeps its legs). ``deleted=include|only`` lists "
    "soft-deleted rows. Saved trades from the portal are stored as a trade record "
    "plus a priced row; the list holds the record (``include_graph_rows=true`` "
    "lists both)."
)


def _register_trade_list(
    router: APIRouter,
    *,
    spec: EntitySpec,
    response_model: type[BaseModel],
    page_model: type[BaseModel],
    summary_model: type[BaseModel] | None,
) -> None:
    """``GET ""`` of a product table: the shared trade-list contract."""

    kind = str(spec.trade_kind)
    # fields=summary keeps trade_info; an entity with a summary model (the
    # commodity swap: typed legs) drops its other JSON columns and uses it.
    keep_json = tuple(
        c
        for c in spec.jsonb_columns
        if c == "trade_info" or (summary_model is None and c != "request")
    )

    @router.get(
        "",
        response_model=page_model,
        responses=error_responses(404),
        summary=f"List {spec.entity} trades owned by the caller",
        description=_TRADE_LIST_DESCRIPTION,
    )
    async def _list(
        *,
        ctx: AuthContext = Depends(get_auth_context),
        ro_engine: AsyncEngine = Depends(get_app_ro_engine),
        limit: int = Query(default=DEFAULT_LIMIT, ge=1, le=MAX_LIMIT),
        offset: int = Query(default=0, ge=0),
        q: str | None = Query(
            default=None,
            max_length=200,
            description="Case-insensitive substring of name, trade ref, external id, counterparty.",
        ),
        book_id: UUID | None = Query(
            default=None, description="Only trades with a live position in this book."
        ),
        include_sub_books: bool = Query(
            default=False, description="With book_id: also the books below it."
        ),
        currency: str | None = Query(default=None, description="ISO currency code."),
        maturity_from: date | None = Query(default=None, description="Maturity on or after."),
        maturity_to: date | None = Query(default=None, description="Maturity on or before."),
        created_from: date | None = Query(default=None, description="Created on or after (UTC)."),
        created_to: date | None = Query(default=None, description="Created on or before (UTC)."),
        deleted: Literal["exclude", "include", "only"] = Query(
            default="exclude",
            description="Soft-deleted rows: exclude (default), include, or only.",
        ),
        include_deleted: bool = Query(
            default=False, description="Shorthand for ``deleted=include``."
        ),
        sort: str | None = Query(
            default=None,
            description=(
                "name, created_at, updated_at, maturity, notional, currency, trade_ref or "
                "trade_date; prefix with '-' for descending."
            ),
        ),
        fields: Literal["full", "summary"] = Query(
            default="full", description="summary = leave the trade JSON out."
        ),
        include_graph_rows: bool = Query(
            default=False,
            description="Also list the priced rows of portal saves.",
        ),
    ) -> Any:  # noqa: ANN401
        filters = TradeFilters(
            q=q,
            currency=normalise_currency(currency),
            maturity_from=maturity_from,
            maturity_to=maturity_to,
            created_from=created_from,
            created_to=created_to,
        )
        filters.check()
        order = parse_trade_sort(sort)
        if book_id is not None:
            scope = await book_scope(
                ro_engine, ctx.uid, book_id, include_sub_books=include_sub_books
            )
            if scope is None:
                from quantra_orchestrator.portfolio.errors import (  # noqa: PLC0415 -- cycle
                    BookNotFoundError,
                )

                raise BookNotFoundError(str(book_id))
            filters.book_ids = scope
        where, binds = trade_where(filters, product_kind=kind)
        repo = CrudRepository(spec, ro_engine=ro_engine)
        visibility = "include" if include_deleted and deleted == "exclude" else deleted
        hide = not include_graph_rows
        columns = (
            tuple(
                c for c in spec.projection_columns if c not in spec.jsonb_columns or c in keep_json
            )
            if fields == "summary"
            else None
        )
        rows = await repo.list(
            owner_uid=ctx.uid,
            limit=limit + 1,
            offset=offset,
            deleted=visibility,
            order_by=order,
            columns=columns,
            hide_linked_graph_rows=hide,
            where=where,
            where_binds=binds,
        )
        has_more = len(rows) > limit
        rows = rows[:limit]
        if offset == 0 and not has_more:
            total, exact = len(rows), True
        else:
            total, exact = await repo.count(
                owner_uid=ctx.uid,
                cap=TOTAL_CAP,
                deleted=visibility,
                hide_linked_graph_rows=hide,
                where=where,
                where_binds=binds,
            )
        books = await books_of_trades(ro_engine, ctx.uid, [(kind, str(r["id"])) for r in rows])
        item_model = response_model
        if columns is not None and summary_model is not None:
            item_model = summary_model
        items = []
        for row in rows:
            if columns is not None and summary_model is None:
                for col in spec.jsonb_columns:
                    row.setdefault(col, [] if col in _ARRAY_JSON_COLUMNS else {})
            row["books"] = books.get((kind, str(row["id"])), [])
            row["book_ids"] = [b.id for b in row["books"]]
            items.append(item_model.model_validate(row))
        page = CountedPageMeta(
            limit=limit, offset=offset, has_more=has_more, total=total, total_exact=exact
        )
        return page_model(items=items, page=page)


# ---------------------------------------------------------------------------
# Immutable view (pricing_history)
# ---------------------------------------------------------------------------


def build_immutable_router(
    *,
    spec: EntitySpec,
    prefix: str,
    tag: str,
    response_model: type[BaseModel],
) -> APIRouter:
    """Read-only router for ``app.pricing_history``.

    No POST / PATCH / DELETE / restore. Writes land via the future
    pricing flow; this surface only lists / reads.
    """

    router = APIRouter(prefix=prefix, tags=[tag], responses=_common_responses())
    page_model = _make_page_model(response_model)

    @router.get(
        "",
        response_model=page_model,
        summary=f"List {spec.entity} rows owned by the caller",
    )
    async def _list(
        ctx: AuthContext = Depends(get_auth_context),
        ro_engine: AsyncEngine = Depends(get_app_ro_engine),
        limit: int = Query(default=DEFAULT_LIMIT, ge=1, le=MAX_LIMIT),
        offset: int = Query(default=0, ge=0),
    ) -> Any:  # noqa: ANN401
        repo = ImmutableRepository(spec, ro_engine=ro_engine)
        rows = await repo.list(owner_uid=ctx.uid, limit=limit + 1, offset=offset)
        has_more = len(rows) > limit
        items = [response_model.model_validate(row) for row in rows[:limit]]
        page = PageMeta(limit=limit, offset=offset, has_more=has_more)
        return page_model(items=items, page=page)

    @router.get(
        "/{resource_id}",
        response_model=response_model,
        responses=error_responses(404),
        summary=f"Fetch one {spec.entity}",
    )
    async def _read(
        resource_id: UUID,
        ctx: AuthContext = Depends(get_auth_context),
        ro_engine: AsyncEngine = Depends(get_app_ro_engine),
    ) -> Any:  # noqa: ANN401
        repo = ImmutableRepository(spec, ro_engine=ro_engine)
        row = await repo.get(owner_uid=ctx.uid, resource_id=resource_id)
        return response_model.model_validate(row)

    return router


__all__ = [
    "build_crud_router",
    "build_immutable_router",
    "decode_change_reason",
    "with_change_reason",
]
