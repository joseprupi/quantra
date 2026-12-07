"""``/v1/market-data/series`` — CRUD for quote SERIES definitions.

The structured catalog rows behind the Quote Book (``md.canonical_ids``):
the metadata (``asset_class``, ``family``, ``currency``, ``tenor``, ``field``,
``frequency``, ``units``, ``description``) that describes a series. The VALUES
of a series are ``md.quote_points``, written via
``POST /v1/market-data/import``; this router is the sanctioned,
auth-gated ``md_rw`` write path for the series DEFINITION itself — the
same principle, extended to ``canonical_ids`` create / edit / delete.

Routes:

* ``POST   /v1/market-data/series``                — create a series (409
  ``name_conflict`` if it already exists, 422 ``validation_error`` on bad
  canonical-id grammar or a blank required field).
* ``GET    /v1/market-data/series``                — list series (paged,
  optional ``q`` substring filter).
* ``GET    /v1/market-data/series/{canonical_id}`` — read one (404 ``not_found``).
* ``PATCH  /v1/market-data/series/{canonical_id}`` — edit metadata (not the id).
* ``DELETE /v1/market-data/series/{canonical_id}`` — soft delete: the series
  is hidden, refuses imports and no longer resolves, its values are kept;
  ``purge=true`` deletes it and its values for good. Reports the saved
  entities that reference the series.
* ``POST   /v1/market-data/series/{canonical_id}:restore`` — undo a soft delete.
* ``GET    /v1/market-data/series/{canonical_id}/versions[/{version_no}]`` —
  the append-only history of the definition (create / amend / delete /
  restore, actor, reason, request id).
* ``DELETE /v1/market-data/series/{canonical_id}/points/{as_of}`` — delete one
  value.

Series and values that came from a data feed (a point whose ``source`` is
not ``manual`` / ``csv``) are protected: PATCH, DELETE and point DELETE
answer 409 ``series_protected`` unless ``force=true``. A delete with
``if_unused=true`` is refused with 409 ``in_use`` while saved curves or
other entities reference the series. Every value change clears the
orchestrator's resolved-quote cache.

Lists take ``deleted=exclude|include|only`` like every other entity list.
Create and PATCH accept a ``change_reason`` in the body or the
``X-Change-Reason`` header; it is stored on the version row.

Owner-agnostic — the ``md.*`` catalog is global to the deployment (no
``owner_uid``). All SQL is delegated to
:mod:`quantra_md_ingester.series` (single-sourced ``md.*`` SQL). Reads and
writes both go through the dedicated ``md_rw`` engine wired for the
import path — this is a low-traffic management surface, and serving its
reads from the same engine keeps the CRUD screen consistent (a list issued
right after a create reflects the new row) without a second pool.
"""

from __future__ import annotations

from datetime import date, datetime
from typing import Annotated, Any, Final, Literal

import structlog
from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request, status
from pydantic import BaseModel, Field, field_validator
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncEngine

from quantra_common.auth.context import AuthContext
from quantra_md_ingester.canonical import parse_canonical_id, validate_canonical_id
from quantra_md_ingester.series import (
    EDITABLE_COLUMNS,
    count_points,
    create_series,
    delete_series,
    get_series,
    get_series_version,
    list_series,
    list_series_versions,
    record_series_version,
    restore_series,
    soft_delete_series,
    update_series,
)
from quantra_orchestrator.auth.dependencies import get_auth_context
from quantra_orchestrator.data.engines import get_md_read_engine, get_md_rw_engine
from quantra_orchestrator.data.errors import InUseError
from quantra_orchestrator.data.routers import decode_change_reason
from quantra_orchestrator.data.schemas import PageMeta
from quantra_orchestrator.errors import request_id_for
from quantra_orchestrator.md.cache_control import clear_quote_cache
from quantra_orchestrator.schemas import error_responses

_log = structlog.get_logger(__name__)

router = APIRouter(prefix="/v1", tags=["market-data-series"])

# Same tokens as every other entity (the former ``market_data_series_*``
# codes are gone; clients branch on these).
SERIES_INVALID_CODE: Final[str] = "validation_error"
SERIES_EXISTS_CODE: Final[str] = "name_conflict"
SERIES_NOT_FOUND_CODE: Final[str] = "not_found"
SERIES_PROTECTED_CODE: Final[str] = "series_protected"
USER_SOURCES: Final[tuple[str, ...]] = ("csv", "manual")
DEFAULT_LIMIT: Final[int] = 200
MAX_LIMIT: Final[int] = 1000

_DEFAULT_FREQUENCY: Final[str] = "daily"
_DEFAULT_UNITS: Final[str] = "decimal_rate"


class SeriesInvalidError(HTTPException):
    """422 — bad canonical-id grammar or an empty required metadata field."""

    code: Final[str] = SERIES_INVALID_CODE

    def __init__(self, detail: str) -> None:
        super().__init__(status_code=422, detail=detail)


class SeriesExistsError(HTTPException):
    """409 — a series with this ``canonical_id`` already exists."""

    code: Final[str] = SERIES_EXISTS_CODE

    def __init__(self, canonical_id: str, *, deleted: bool = False) -> None:
        detail = (
            f"series {canonical_id!r} exists but was deleted; restore it with "
            f"POST /v1/market-data/series/{canonical_id}:restore."
            if deleted
            else f"series {canonical_id!r} already exists."
        )
        super().__init__(status_code=status.HTTP_409_CONFLICT, detail=detail)
        self.details = [
            {
                "entity": "market_data_series",
                "name": canonical_id,
                "operation": "create",
                "deleted": deleted,
            }
        ]


class SeriesNotFoundError(HTTPException):
    """404 — no series with this ``canonical_id``."""

    code: Final[str] = SERIES_NOT_FOUND_CODE

    def __init__(self, canonical_id: str, what: str = "series") -> None:
        super().__init__(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"{what} {canonical_id!r} does not exist.",
        )


class SeriesProtectedError(HTTPException):
    """409 — the series (or value) was ingested from a data feed."""

    code: Final[str] = SERIES_PROTECTED_CODE

    def __init__(self, canonical_id: str, sources: list[str], action: str) -> None:
        super().__init__(
            status_code=status.HTTP_409_CONFLICT,
            detail=(
                f"{canonical_id!r} holds values ingested from {', '.join(sources)}; "
                f"{action} it only with force=true (the next feed run may write them again)."
            ),
        )
        self.details = [{"canonical_id": canonical_id, "sources": sources}]


def _text_field(value: str | None) -> str | None:
    if value is None:
        return None
    if "\x00" in value:
        msg = "must not contain the NUL character"
        raise ValueError(msg)
    return value.strip()


class SeriesCreateRequest(BaseModel):
    """Body for ``POST /v1/market-data/series``.

    ``canonical_id``, ``asset_class`` and ``currency`` are required; the
    remaining structural fields (``family``, ``instrument``, ``tenor``,
    ``field``) are derived from the canonical-id grammar when omitted, and
    ``frequency`` / ``units`` fall back to the catalog defaults. This keeps
    every ``NOT NULL`` column populated while matching the Quote Book's
    minimal "new series" form.
    """

    model_config = {"extra": "forbid"}

    canonical_id: str = Field(min_length=1, max_length=200, description="Series canonical id.")
    asset_class: str = Field(min_length=1, max_length=50, description="e.g. RATES, INFLATION.")
    currency: str = Field(min_length=1, max_length=20, description="3-letter currency / ticker.")
    family: str | None = Field(default=None, description="e.g. IRS, SOFR, HICP.")
    instrument: str | None = Field(default=None, description="Instrument descriptor.")
    tenor: str | None = Field(default=None, description="e.g. 5Y, 3M.")
    field: str | None = Field(default=None, description="e.g. RATE, VOL, YIELD.")
    frequency: str | None = Field(default=None, description="Default ``daily``.")
    units: str | None = Field(default=None, description="Default ``decimal_rate``.")
    description: str | None = Field(default=None, description="Free-form label.")
    change_reason: str | None = Field(
        default=None, max_length=500, description="Reason stored on the version row."
    )

    @field_validator("*", mode="after")
    @classmethod
    def _clean(cls, value: Any) -> Any:  # noqa: ANN401 -- every str field
        return _text_field(value) if isinstance(value, str) else value

    @field_validator("canonical_id", "asset_class", "currency")
    @classmethod
    def _non_blank(cls, value: str) -> str:
        if not value:
            msg = "must not be blank"
            raise ValueError(msg)
        return value


class SeriesPatchRequest(BaseModel):
    """Body for ``PATCH /v1/market-data/series/{canonical_id}``.

    Every field is optional; only the fields explicitly supplied are updated
    (``canonical_id`` itself is immutable and cannot be patched). A field set
    to an empty string that maps to a ``NOT NULL`` column is rejected (422).
    """

    model_config = {"extra": "forbid"}

    asset_class: str | None = None
    family: str | None = None
    instrument: str | None = None
    currency: str | None = None
    tenor: str | None = None
    field: str | None = None
    frequency: str | None = None
    units: str | None = None
    description: str | None = None
    change_reason: str | None = Field(
        default=None, max_length=500, description="Reason stored on the version row."
    )

    @field_validator("*", mode="after")
    @classmethod
    def _clean(cls, value: Any) -> Any:  # noqa: ANN401 -- every str field
        return _text_field(value) if isinstance(value, str) else value


class SeriesOut(BaseModel):
    """One ``md.canonical_ids`` catalog row."""

    canonical_id: str
    asset_class: str
    family: str | None
    instrument: str
    currency: str
    tenor: str | None
    field: str
    frequency: str
    units: str
    description: str | None
    created_at: datetime
    updated_at: datetime
    deleted_at: datetime | None = None
    version: int | None = Field(
        default=None, description="Latest version number of the definition (history)."
    )


class SeriesListResponse(BaseModel):
    """A page of the series catalog (management table + dropdown source).

    ``items`` + ``page`` is the shape every list uses; ``series`` (same rows)
    and ``count`` (total matching rows) are kept for existing clients.
    """

    items: list[SeriesOut]
    page: PageMeta
    series: list[SeriesOut]
    count: int


class SeriesReference(BaseModel):
    entity: str
    id: str
    name: str


class SeriesDeleteResponse(BaseModel):
    """Outcome of a series delete, including the cascaded value count."""

    canonical_id: str
    deleted: bool
    deleted_quote_points: int = Field(
        description="Values removed: 0 for the default (restorable) delete, all of them "
        "with purge=true."
    )
    kept_quote_points: int = Field(
        default=0, description="Values kept with the soft-deleted series (restorable)."
    )
    restorable: bool = Field(
        default=False, description="True unless purge=true: POST ...:restore undoes it."
    )
    referenced_by: list[SeriesReference] = Field(
        default_factory=list,
        description="Saved entities that still reference the deleted series.",
    )


class SeriesVersion(BaseModel):
    """One entry of a series' history."""

    version_no: int
    change_type: str
    change_reason: str | None = None
    changed_by: str
    changed_at: datetime
    request_id: str | None = None
    payload: dict[str, Any] | None = Field(
        default=None, description="The definition after the change (detail route only)."
    )


class SeriesVersionList(BaseModel):
    canonical_id: str
    items: list[SeriesVersion]


class PointDeleteResponse(BaseModel):
    canonical_id: str
    as_of: date
    deleted: bool


# Columns that map to a ``NOT NULL`` / non-empty-checked catalog column: a
# PATCH may not blank them out.
_REQUIRED_TEXT_COLUMNS: Final[frozenset[str]] = frozenset(
    {"asset_class", "instrument", "currency", "field", "frequency", "units"}
)


def _row_to_out(row: dict[str, Any]) -> SeriesOut:
    return SeriesOut(
        canonical_id=row["canonical_id"],
        asset_class=row["asset_class"],
        family=row["family"],
        instrument=row["instrument"],
        currency=row["currency"],
        tenor=row["tenor"],
        field=row["field"],
        frequency=row["frequency"],
        units=row["units"],
        description=row["description"],
        created_at=row["created_at"],
        updated_at=row["updated_at"],
        deleted_at=row.get("deleted_at"),
        version=row.get("version"),
    )


def _reason(body_reason: str | None, header: str | None) -> str | None:
    return body_reason or decode_change_reason(header)


_REASON_HEADER = Header(
    alias="X-Change-Reason",
    description="Optional reason for the change (percent-encode non-ASCII); max 500.",
)


_FEED_SOURCES_SQL = text(
    "SELECT DISTINCT source FROM md.quote_points "
    "WHERE canonical_id = :canonical_id AND source <> ALL(:user_sources) "
    "ORDER BY source"
)


async def _feed_sources(engine: AsyncEngine, canonical_id: str) -> list[str]:
    async with engine.connect() as conn:
        rows = (
            await conn.execute(
                _FEED_SOURCES_SQL,
                {"canonical_id": canonical_id, "user_sources": list(USER_SOURCES)},
            )
        ).mappings()
        return [str(r["source"]) for r in rows.all()]


# Saved entities whose JSON names a canonical id (curve points, credit
# curves, fx spots by quote id, snapshots, commodity curve prices linked by
# ``quote_id``). Scoped to the caller.
_REFERENCE_TABLES: Final[tuple[tuple[str, str, tuple[str, ...]], ...]] = (
    ("curve", "curves", ("points", "body")),
    ("credit_curve", "credit_curves", ("body",)),
    ("snapshot", "snapshots", ("content",)),
    ("vol_surface", "vol_surfaces", ("payload",)),
    ("index", "indices", ("body",)),
    ("commodity_curve", "commodity_curves", ("contract", "average_quotes")),
)


async def _series_references(
    request: Request, owner_uid: str, canonical_id: str
) -> list[SeriesReference]:
    """Live entities of the caller that reference ``canonical_id`` (best effort)."""

    engine: AsyncEngine | None = getattr(request.app.state, "app_ro_engine", None)
    if engine is None:
        return []
    pattern = (
        '%"' + canonical_id.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + '"%'
    )
    found: list[SeriesReference] = []
    async with engine.connect() as conn:
        for entity, table, columns in _REFERENCE_TABLES:
            clause = " OR ".join(f"t.{c}::text LIKE :pattern ESCAPE '\\'" for c in columns)
            sql = text(
                f"SELECT t.id::text AS id, t.name FROM app.{table} AS t "  # noqa: S608
                f"WHERE t.owner_uid = :owner AND t.deleted_at IS NULL AND ({clause}) LIMIT 50"
            )
            rows = (await conn.execute(sql, {"owner": owner_uid, "pattern": pattern})).mappings()
            found.extend(
                SeriesReference(entity=entity, id=str(r["id"]), name=str(r["name"]))
                for r in rows.all()
            )
        fx = (
            await conn.execute(
                text(
                    "SELECT t.id::text AS id, t.name FROM app.fx_spots AS t "
                    "WHERE t.owner_uid = :owner AND t.deleted_at IS NULL "
                    "AND t.quote_id = :cid LIMIT 50"
                ),
                {"owner": owner_uid, "cid": canonical_id},
            )
        ).mappings()
        found.extend(
            SeriesReference(entity="fx_spot", id=str(r["id"]), name=str(r["name"]))
            for r in fx.all()
        )
    return found


def _build_insert_fields(body: SeriesCreateRequest) -> dict[str, Any]:
    """Assemble the full insert column set, deriving structural gaps.

    The canonical-id grammar (validated by the caller) always yields a
    non-empty ``instrument`` / ``field`` (and ``family`` / ``tenor``), so any
    omitted structural column is back-filled from it — guaranteeing every
    ``NOT NULL`` catalog column is populated.
    """

    parts = parse_canonical_id(body.canonical_id)
    return {
        "canonical_id": body.canonical_id,
        "asset_class": body.asset_class,
        "family": body.family if body.family is not None else parts["family"],
        "instrument": body.instrument or parts["instrument"],
        "currency": body.currency,
        "tenor": body.tenor if body.tenor is not None else parts["tenor"],
        "field": body.field or parts["field"],
        "frequency": body.frequency or _DEFAULT_FREQUENCY,
        "units": body.units or _DEFAULT_UNITS,
        "description": body.description,
    }


async def _record(
    conn: Any,  # noqa: ANN401 -- AsyncConnection
    row: dict[str, Any],
    *,
    change_type: str,
    ctx: AuthContext,
    request: Request,
    reason: str | None,
) -> dict[str, Any]:
    version = await record_series_version(
        conn,
        row,
        change_type=change_type,
        changed_by=ctx.uid,
        change_reason=reason,
        request_id=request_id_for(request),
    )
    return {**row, "version": version}


@router.post(
    "/market-data/series",
    response_model=SeriesOut,
    status_code=status.HTTP_201_CREATED,
    responses=error_responses(401, 409, 422, 503),
)
async def create_market_data_series(
    body: SeriesCreateRequest,
    request: Request,
    ctx: Annotated[AuthContext, Depends(get_auth_context)],
    engine: Annotated[AsyncEngine, Depends(get_md_rw_engine)],
    change_reason: Annotated[str | None, _REASON_HEADER] = None,
) -> SeriesOut:
    """Define a new quote series (structured ``md.canonical_ids`` row)."""

    canonical_id = body.canonical_id
    if not validate_canonical_id(canonical_id):
        raise SeriesInvalidError(f"invalid canonical_id: {body.canonical_id!r}")
    fields = _build_insert_fields(body.model_copy(update={"canonical_id": canonical_id}))
    reason = _reason(body.change_reason, change_reason)
    async with engine.begin() as conn:
        row = await create_series(conn, fields)
        if row is None:
            existing = await get_series(conn, canonical_id, include_deleted=True)
            raise SeriesExistsError(
                canonical_id, deleted=bool(existing and existing.get("deleted_at"))
            )
        row = await _record(
            conn, row, change_type="create", ctx=ctx, request=request, reason=reason
        )
    _log.info("orchestrator.market_data_series.create", uid=ctx.uid, canonical_id=canonical_id)
    return _row_to_out(row)


@router.get(
    "/market-data/series",
    response_model=SeriesListResponse,
    responses=error_responses(401, 503),
)
async def list_market_data_series(
    *,
    ctx: Annotated[AuthContext, Depends(get_auth_context)],
    engine: Annotated[AsyncEngine, Depends(get_md_read_engine)],
    limit: Annotated[int, Query(ge=1, le=MAX_LIMIT)] = DEFAULT_LIMIT,
    offset: Annotated[int, Query(ge=0)] = 0,
    q: Annotated[
        str | None,
        Query(max_length=200, description="Case-insensitive substring of id or description."),
    ] = None,
    deleted: Annotated[
        Literal["exclude", "include", "only"],
        Query(description="Live series (default), both, or only deleted ones."),
    ] = "exclude",
) -> SeriesListResponse:
    """List series ordered by canonical id (paged; ``q`` filters)."""

    async with engine.connect() as conn:
        rows = await list_series(conn, deleted=deleted)
    if q:
        needle = q.lower()
        rows = [
            r
            for r in rows
            if needle in r["canonical_id"].lower() or needle in (r["description"] or "").lower()
        ]
    page_rows = rows[offset : offset + limit]
    items = [_row_to_out(r) for r in page_rows]
    return SeriesListResponse(
        items=items,
        page=PageMeta(limit=limit, offset=offset, has_more=offset + limit < len(rows)),
        series=items,
        count=len(rows),
    )


@router.get(
    "/market-data/series/{canonical_id}",
    response_model=SeriesOut,
    responses=error_responses(401, 404, 503),
)
async def read_market_data_series(
    canonical_id: str,
    ctx: Annotated[AuthContext, Depends(get_auth_context)],
    engine: Annotated[AsyncEngine, Depends(get_md_read_engine)],
    include_deleted: Annotated[
        bool, Query(description="Also return the series when it is soft-deleted.")
    ] = False,
) -> SeriesOut:
    """Read one series by canonical id."""

    async with engine.connect() as conn:
        row = await get_series(conn, canonical_id, include_deleted=include_deleted)
    if row is None:
        raise SeriesNotFoundError(canonical_id)
    return _row_to_out(row)


@router.patch(
    "/market-data/series/{canonical_id}",
    response_model=SeriesOut,
    responses=error_responses(401, 404, 409, 422, 503),
)
async def patch_market_data_series(
    *,
    canonical_id: str,
    body: SeriesPatchRequest,
    request: Request,
    ctx: Annotated[AuthContext, Depends(get_auth_context)],
    engine: Annotated[AsyncEngine, Depends(get_md_rw_engine)],
    force: Annotated[
        bool, Query(description="Allow editing a series that holds feed-ingested values.")
    ] = False,
    change_reason: Annotated[str | None, _REASON_HEADER] = None,
) -> SeriesOut:
    """Edit a series' metadata (never its canonical id).

    Only ``description`` may be edited on a series that holds values from a
    data feed, unless ``force=true`` (the feed defines its units and shape).
    """

    patch = {k: v for k, v in body.model_dump(exclude_unset=True).items() if k in EDITABLE_COLUMNS}
    for col in _REQUIRED_TEXT_COLUMNS & patch.keys():
        value = patch[col]
        if value is None or (isinstance(value, str) and not value.strip()):
            raise SeriesInvalidError(f"{col} must not be empty.")
    if not force and set(patch) - {"description"}:
        sources = await _feed_sources(engine, canonical_id)
        if sources:
            raise SeriesProtectedError(canonical_id, sources, "edit")
    reason = _reason(body.change_reason, change_reason)
    async with engine.begin() as conn:
        row = await update_series(conn, canonical_id, patch)
        if row is None:
            raise SeriesNotFoundError(canonical_id)
        if patch:
            row = await _record(
                conn, row, change_type="amend", ctx=ctx, request=request, reason=reason
            )
    _log.info("orchestrator.market_data_series.patch", uid=ctx.uid, canonical_id=canonical_id)
    return _row_to_out(row)


@router.delete(
    "/market-data/series/{canonical_id}",
    response_model=SeriesDeleteResponse,
    responses=error_responses(401, 404, 409, 503),
)
async def delete_market_data_series(
    *,
    canonical_id: str,
    request: Request,
    ctx: Annotated[AuthContext, Depends(get_auth_context)],
    engine: Annotated[AsyncEngine, Depends(get_md_rw_engine)],
    force: Annotated[
        bool, Query(description="Allow deleting a series that holds feed-ingested values.")
    ] = False,
    if_unused: Annotated[
        bool, Query(description="Refuse (409 in_use) while saved entities reference it.")
    ] = False,
    purge: Annotated[
        bool,
        Query(description="Delete the series and its values for good (cannot be restored)."),
    ] = False,
    change_reason: Annotated[str | None, _REASON_HEADER] = None,
) -> SeriesDeleteResponse:
    """Delete a series.

    By default the series is soft-deleted: it disappears from lists, refuses
    imports and stops resolving for pricing, and its values are kept so
    ``POST .../{canonical_id}:restore`` brings it back. ``purge=true`` also
    deletes the values, which cannot be undone (a soft-deleted series can be
    purged too). Feed-ingested series need ``force=true``. The response lists
    saved entities that still reference the series.
    """

    async with engine.connect() as conn:
        exists = await get_series(conn, canonical_id, include_deleted=purge)
    if exists is None:
        raise SeriesNotFoundError(canonical_id)
    if not force:
        sources = await _feed_sources(engine, canonical_id)
        if sources:
            raise SeriesProtectedError(canonical_id, sources, "delete")
    references = await _series_references(request, ctx.uid, canonical_id)
    if if_unused and references:
        raise InUseError(
            entity="market_data_series",
            dependents=[r.model_dump() for r in references],
        )
    reason = decode_change_reason(change_reason)
    kept = 0
    async with engine.begin() as conn:
        if purge:
            deleted_quote_points = await delete_series(conn, canonical_id)
            if deleted_quote_points is None:
                raise SeriesNotFoundError(canonical_id)
            await _record(
                conn,
                {**exists, "deleted_at": exists.get("deleted_at")},
                change_type="delete",
                ctx=ctx,
                request=request,
                reason=reason or "purged with its values",
            )
        else:
            row = await soft_delete_series(conn, canonical_id, actor=ctx.uid)
            if row is None:
                raise SeriesNotFoundError(canonical_id)
            await _record(conn, row, change_type="delete", ctx=ctx, request=request, reason=reason)
            deleted_quote_points = 0
            kept = await count_points(conn, canonical_id)
    await clear_quote_cache(request.app)
    _log.info(
        "orchestrator.market_data_series.delete",
        uid=ctx.uid,
        canonical_id=canonical_id,
        deleted_quote_points=deleted_quote_points,
        purged=purge,
        forced=force,
    )
    return SeriesDeleteResponse(
        canonical_id=canonical_id,
        deleted=True,
        deleted_quote_points=deleted_quote_points,
        kept_quote_points=kept,
        restorable=not purge,
        referenced_by=references,
    )


@router.post(
    "/market-data/series/{canonical_id}:restore",
    response_model=SeriesOut,
    responses=error_responses(401, 404, 503),
    summary="Restore a soft-deleted series",
)
async def restore_market_data_series(
    canonical_id: str,
    request: Request,
    ctx: Annotated[AuthContext, Depends(get_auth_context)],
    engine: Annotated[AsyncEngine, Depends(get_md_rw_engine)],
    change_reason: Annotated[str | None, _REASON_HEADER] = None,
) -> SeriesOut:
    """Undo a soft delete: the series and its kept values are live again."""

    async with engine.begin() as conn:
        row = await restore_series(conn, canonical_id)
        if row is None:
            raise SeriesNotFoundError(canonical_id, what="deleted series")
        row = await _record(
            conn,
            row,
            change_type="restore",
            ctx=ctx,
            request=request,
            reason=decode_change_reason(change_reason),
        )
    await clear_quote_cache(request.app)
    _log.info("orchestrator.market_data_series.restore", uid=ctx.uid, canonical_id=canonical_id)
    return _row_to_out(row)


def _version_out(row: dict[str, Any], *, with_payload: bool) -> SeriesVersion:
    return SeriesVersion(
        version_no=int(row["version_no"]),
        change_type=str(row["change_type"]),
        change_reason=row.get("change_reason"),
        changed_by=str(row["changed_by"]),
        changed_at=row["changed_at"],
        request_id=row.get("request_id"),
        payload=dict(row["payload"]) if with_payload else None,
    )


@router.get(
    "/market-data/series/{canonical_id}/versions",
    response_model=SeriesVersionList,
    responses=error_responses(401, 404, 503),
    summary="History of a series definition",
)
async def list_market_data_series_versions(
    canonical_id: str,
    ctx: Annotated[AuthContext, Depends(get_auth_context)],
    engine: Annotated[AsyncEngine, Depends(get_md_read_engine)],
) -> SeriesVersionList:
    """Every create / amend / delete / restore of the series, newest first."""

    async with engine.connect() as conn:
        rows = await list_series_versions(conn, canonical_id)
    if not rows:
        raise SeriesNotFoundError(canonical_id)
    return SeriesVersionList(
        canonical_id=canonical_id, items=[_version_out(r, with_payload=False) for r in rows]
    )


@router.get(
    "/market-data/series/{canonical_id}/versions/{version_no}",
    response_model=SeriesVersion,
    responses=error_responses(401, 404, 503),
    summary="One version of a series definition",
)
async def read_market_data_series_version(
    canonical_id: str,
    version_no: int,
    ctx: Annotated[AuthContext, Depends(get_auth_context)],
    engine: Annotated[AsyncEngine, Depends(get_md_read_engine)],
) -> SeriesVersion:
    """One version with the definition as it was after that change."""

    async with engine.connect() as conn:
        row = await get_series_version(conn, canonical_id, version_no)
    if row is None:
        raise SeriesNotFoundError(f"{canonical_id} v{version_no}", what="version")
    return _version_out(row, with_payload=True)


_SOURCE_OF_POINT_SQL = text(
    "SELECT source FROM md.quote_points "
    "WHERE canonical_id = :canonical_id AND (as_of AT TIME ZONE 'UTC')::date = :as_of"
)
_DELETE_POINT_SQL = text(
    "DELETE FROM md.quote_points "
    "WHERE canonical_id = :canonical_id AND (as_of AT TIME ZONE 'UTC')::date = :as_of "
    "RETURNING canonical_id"
)


@router.delete(
    "/market-data/series/{canonical_id}/points/{as_of}",
    response_model=PointDeleteResponse,
    responses=error_responses(401, 404, 409, 503),
    summary="Delete one value of a series",
)
async def delete_market_data_point(
    *,
    canonical_id: str,
    as_of: date,
    request: Request,
    ctx: Annotated[AuthContext, Depends(get_auth_context)],
    engine: Annotated[AsyncEngine, Depends(get_md_rw_engine)],
    force: Annotated[
        bool, Query(description="Allow deleting a value ingested from a data feed.")
    ] = False,
) -> PointDeleteResponse:
    """Delete the value of ``canonical_id`` dated ``as_of`` (a wrong import, say)."""

    params = {"canonical_id": canonical_id, "as_of": as_of}
    async with engine.begin() as conn:
        found = (await conn.execute(_SOURCE_OF_POINT_SQL, params)).mappings().one_or_none()
        if found is None:
            raise SeriesNotFoundError(f"{canonical_id} @ {as_of.isoformat()}", what="value")
        source = str(found["source"])
        if source not in USER_SOURCES and not force:
            raise SeriesProtectedError(canonical_id, [source], "delete this value of")
        await conn.execute(_DELETE_POINT_SQL, params)
    await clear_quote_cache(request.app)
    _log.info(
        "orchestrator.market_data_series.point_delete",
        uid=ctx.uid,
        canonical_id=canonical_id,
        as_of=as_of.isoformat(),
        source=source,
    )
    return PointDeleteResponse(canonical_id=canonical_id, as_of=as_of, deleted=True)
