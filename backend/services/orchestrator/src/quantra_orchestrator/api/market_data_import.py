"""``POST /v1/market-data/import`` — user market-data import.

The sanctioned, auth-gated, provenance-tagged write path into the SHARED
``md.*`` catalog. Until now ``md.quote_points`` was written only by the
ingester's vendor / synthetic connectors; this endpoint lets an
authenticated user load their own quotes and have the pricing stack
resolve them exactly like any other market data.

Request — EITHER of two content types on the same URL:

* ``multipart/form-data`` with a ``file`` part: a CSV whose rows are
  ``canonical_id, as_of (YYYY-MM-DD), value[, source, meta_json]`` (an
  optional header row is auto-detected). Default provenance ``source="csv"``
  (a per-row ``source`` column overrides it).
* ``application/json`` body ``{"quotes": [{"canonical_id", "as_of",
  "value", "source"?, "meta"?}, ...]}``. Default provenance
  ``source="manual"`` (a per-quote ``source`` overrides it).

Response ``200`` — the per-row import report::

    {
      "imported": <int>,   # rows upserted into md.quote_points
      "skipped":  <int>,   # rows dropped for a per-row reason
      "errors":   [ {"row": <int>, "reason": <str>}, ... ],
      "source":   <str>    # the effective default provenance tag
    }

Soft per-row failures (bad canonical-id grammar, unparseable value/date,
a non-finite value, in-batch duplicate key, a value that would overwrite a
feed-ingested point) are reported in ``errors`` — NOT a 5xx. Hard
failures (missing file, unparseable body, empty batch) return 422
``validation_error``; a missing or unsupported ``Content-Type`` returns
415 ``unsupported_media_type`` (a body without a content type is a
"simple" cross-site request a web page could send to a local install).

Provenance: a row's ``source`` is ``manual`` (JSON) or ``csv`` (file); a
caller-supplied per-row label is kept in ``meta.source_label`` instead of
replacing the stored provenance, so a user value can never pose as a feed
value. Values ingested from a feed (any other ``source``) are not
overwritten unless ``?overwrite_feed_values=true``.

After a successful import the orchestrator's resolved-quote cache is
cleared, so the next price sees the new values immediately.

The upsert itself is delegated verbatim to the ingester's shared writer
(``quantra_md_ingester.user_import.import_user_quotes`` →
``quantra_md_ingester.writer``) so no MD SQL is duplicated here, and it
writes through a dedicated ``md_rw`` engine kept separate from the
request-path ``md_ro`` reader (pool isolation).
"""

from __future__ import annotations

import csv
import math
from datetime import date
from typing import Annotated, Any, Final

import structlog
from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from pydantic import BaseModel, Field, ValidationError
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncEngine

from quantra_common.auth.context import AuthContext
from quantra_md_ingester.user_import import (
    SOURCE_CSV,
    SOURCE_MANUAL,
    ImportReport,
    ImportRowError,
    UserQuoteInput,
    import_user_quotes,
    parse_csv,
)
from quantra_orchestrator.auth.dependencies import get_auth_context
from quantra_orchestrator.data.engines import get_md_rw_engine
from quantra_orchestrator.md.cache_control import clear_quote_cache
from quantra_orchestrator.schemas import error_responses

_log = structlog.get_logger(__name__)

router = APIRouter(prefix="/v1", tags=["market-data-import"])

IMPORT_BAD_REQUEST_CODE: Final[str] = "validation_error"
UNSUPPORTED_MEDIA_TYPE_CODE: Final[str] = "unsupported_media_type"
_MULTIPART_CT: Final[str] = "multipart/form-data"
_JSON_CT: Final[str] = "application/json"
USER_SOURCES: Final[frozenset[str]] = frozenset({SOURCE_CSV, SOURCE_MANUAL})


class ImportBadRequestError(HTTPException):
    """422 for a hard, whole-request failure (bad envelope, not a bad row).

    A well-formed batch that happens to contain bad rows is a 200 with a
    non-empty ``errors`` list instead.
    """

    code: Final[str] = IMPORT_BAD_REQUEST_CODE

    def __init__(self, detail: str, details: list[dict[str, Any]] | None = None) -> None:
        super().__init__(status_code=422, detail=detail)
        self.details = details


class UnsupportedMediaTypeError(HTTPException):
    code: Final[str] = UNSUPPORTED_MEDIA_TYPE_CODE

    def __init__(self, content_type: str) -> None:
        super().__init__(
            status_code=status.HTTP_415_UNSUPPORTED_MEDIA_TYPE,
            detail=(
                f"Unsupported content type {content_type or '(none)'!r}; use "
                "multipart/form-data (CSV file) or application/json (quotes batch)."
            ),
        )


class ImportQuoteIn(BaseModel):
    """One quote in the JSON import batch."""

    model_config = {"extra": "forbid"}

    canonical_id: str = Field(min_length=1, max_length=200, description="Target canonical id.")
    as_of: str = Field(max_length=40, description="Observation date, ``YYYY-MM-DD``.")
    value: float = Field(
        allow_inf_nan=False, description="Quote value (decimal rate / level); finite."
    )
    source: str | None = Field(
        default=None,
        max_length=100,
        description=(
            "Optional label for where the value came from. Stored in "
            "``meta.source_label``; the stored provenance is always ``manual``."
        ),
    )
    meta: dict[str, Any] | None = Field(
        default=None, description="Optional free-form per-row metadata."
    )


class MarketDataImportRequest(BaseModel):
    """The ``application/json`` import body."""

    model_config = {"extra": "forbid"}

    quotes: list[ImportQuoteIn] = Field(description="Quotes to import.")


class ImportRowErrorOut(BaseModel):
    """One soft, per-row failure surfaced in the report body."""

    row: int = Field(description="1-based row / array index that failed.")
    reason: str = Field(description="Human-readable reason the row was skipped.")


class MarketDataImportResponse(BaseModel):
    """The per-row import report (HTTP 200)."""

    imported: int = Field(description="Rows upserted into ``md.quote_points``.")
    skipped: int = Field(description="Rows dropped for a per-row reason.")
    errors: list[ImportRowErrorOut] = Field(
        description="Per-row failures; empty when every row imported."
    )
    source: str = Field(description="Effective default provenance tag (``csv`` or ``manual``).")


def _report_to_response(report: ImportReport, *, source: str) -> MarketDataImportResponse:
    return MarketDataImportResponse(
        imported=report.imported,
        skipped=report.skipped,
        errors=[ImportRowErrorOut(row=e.row, reason=e.reason) for e in report.errors],
        source=source,
    )


async def _read_csv_inputs(request: Request) -> list[UserQuoteInput]:
    """Extract the uploaded CSV, parse it, and fold parse errors into rows.

    Parse-stage errors (bad column count, non-numeric value, bad meta json)
    are turned into pre-failed :class:`UserQuoteInput`-less rows by raising
    them straight into the report: we return the parsed inputs and let the
    caller merge the parse errors. To keep the merge simple we attach the
    parse errors onto the request via the returned tuple.
    """

    try:
        form = await request.form()
    except (ValueError, AssertionError) as exc:
        raise ImportBadRequestError(f"Malformed multipart body: {exc}") from exc
    try:
        upload = form.get("file")
        if upload is None or isinstance(upload, str):
            raise ImportBadRequestError(
                "multipart/form-data request must include a 'file' part with the CSV upload."
            )
        raw = await upload.read()
        try:
            text_data = raw.decode("utf-8")
        except UnicodeDecodeError as exc:
            raise ImportBadRequestError("Uploaded file is not valid UTF-8 text.") from exc
    finally:
        # Close the SpooledTemporaryFile backing every UploadFile so its
        # temp file is released promptly (an un-closed handle surfaces as a
        # ResourceWarning at GC time).
        await form.close()
    try:
        quotes, parse_errors = parse_csv(text_data)
    except csv.Error as exc:
        raise ImportBadRequestError(f"The CSV file cannot be parsed: {exc}") from exc
    # Stash parse errors on the request state so the handler can merge them
    # into the DB-stage report (parse errors are per-row soft errors too).
    request.state.csv_parse_errors = parse_errors
    return quotes


async def _read_json_inputs(request: Request) -> list[UserQuoteInput]:
    try:
        body = await request.json()
    except (ValueError, TypeError) as exc:
        raise ImportBadRequestError("Request body is not valid JSON.") from exc
    try:
        parsed = MarketDataImportRequest.model_validate(body)
    except ValidationError as exc:
        details = [
            {"loc": [str(p) for p in err.get("loc", ())], "msg": err.get("msg", "")}
            for err in exc.errors()
        ]
        raise ImportBadRequestError("Invalid import batch.", details=details) from exc
    return [
        UserQuoteInput(
            row=index + 1,
            canonical_id=q.canonical_id,
            as_of=q.as_of,
            value=q.value,
            source=q.source,
            meta=q.meta,
        )
        for index, q in enumerate(parsed.quotes)
    ]


_FEED_POINTS_SQL = text(
    "SELECT canonical_id, (as_of AT TIME ZONE 'UTC')::date AS as_of, source "
    "FROM md.quote_points "
    "WHERE canonical_id = ANY(:ids) "
    "AND (as_of AT TIME ZONE 'UTC')::date = ANY(:dates) "
    "AND source <> ALL(:user_sources)"
)


def _normalise_sources(inputs: list[UserQuoteInput]) -> None:
    """Keep a caller-supplied ``source`` as a label; never as provenance."""

    for item in inputs:
        if item.source is not None and item.source not in USER_SOURCES:
            item.meta = {**(item.meta or {}), "source_label": item.source}
            item.source = None


def _reject_non_finite(
    inputs: list[UserQuoteInput],
) -> tuple[list[UserQuoteInput], list[ImportRowError]]:
    kept: list[UserQuoteInput] = []
    errors: list[ImportRowError] = []
    for item in inputs:
        if isinstance(item.value, float) and not math.isfinite(item.value):
            errors.append(ImportRowError(row=item.row, reason="value must be a finite number"))
        else:
            kept.append(item)
    return kept, errors


async def _protect_feed_values(
    engine: AsyncEngine, inputs: list[UserQuoteInput]
) -> tuple[list[UserQuoteInput], list[ImportRowError]]:
    """Refuse rows that would overwrite a value ingested from a feed."""

    keys: dict[tuple[str, date], list[UserQuoteInput]] = {}
    for item in inputs:
        try:
            day = date.fromisoformat(item.as_of.strip()[:10])
        except ValueError:
            continue  # the importer reports the bad date
        keys.setdefault((item.canonical_id.strip(), day), []).append(item)
    if not keys:
        return inputs, []
    async with engine.connect() as conn:
        rows = (
            (
                await conn.execute(
                    _FEED_POINTS_SQL,
                    {
                        "ids": sorted({k[0] for k in keys}),
                        "dates": sorted({k[1] for k in keys}),
                        "user_sources": sorted(USER_SOURCES),
                    },
                )
            )
            .mappings()
            .all()
        )
    protected = {(r["canonical_id"], r["as_of"]): r["source"] for r in rows}
    kept: list[UserQuoteInput] = []
    errors: list[ImportRowError] = []
    for item in inputs:
        try:
            key = (item.canonical_id.strip(), date.fromisoformat(item.as_of.strip()[:10]))
        except ValueError:
            kept.append(item)
            continue
        source = protected.get(key)
        if source is None:
            kept.append(item)
        else:
            errors.append(
                ImportRowError(
                    row=item.row,
                    reason=(
                        f"{key[0]} on {key[1].isoformat()} already holds a value ingested "
                        f"from {source!r}; it is not overwritten (send "
                        "overwrite_feed_values=true to replace it)"
                    ),
                )
            )
    return kept, errors


@router.post(
    "/market-data/import",
    response_model=MarketDataImportResponse,
    responses=error_responses(401, 413, 415, 422, 503),
    openapi_extra={
        "requestBody": {
            "required": True,
            "content": {
                "application/json": {
                    "schema": {"$ref": "#/components/schemas/MarketDataImportRequest"}
                },
                "multipart/form-data": {
                    "schema": {
                        "type": "object",
                        "required": ["file"],
                        "properties": {
                            "file": {
                                "type": "string",
                                "format": "binary",
                                "description": (
                                    "CSV rows: canonical_id, as_of (YYYY-MM-DD), value"
                                    "[, source label, meta_json]; header optional."
                                ),
                            }
                        },
                    }
                },
            },
        }
    },
)
async def import_market_data(
    request: Request,
    ctx: Annotated[AuthContext, Depends(get_auth_context)],
    engine: Annotated[AsyncEngine, Depends(get_md_rw_engine)],
    overwrite_feed_values: Annotated[
        bool,
        Query(description="Replace values that were ingested from a data feed."),
    ] = False,
) -> MarketDataImportResponse:
    """Import user quotes (CSV upload or JSON batch) into the shared ``md.*``.

    Auth is required (401 with ``code="unauthenticated"`` otherwise). The
    content type selects the parser and the provenance tag. Returns a
    per-row report; a batch with some bad rows still succeeds (200) and
    reports the bad rows in ``errors``.
    """

    content_type = request.headers.get("content-type", "").lower()
    request.state.csv_parse_errors = []

    if content_type.startswith(_MULTIPART_CT):
        default_source = SOURCE_CSV
        inputs = await _read_csv_inputs(request)
    elif content_type.startswith(_JSON_CT):
        default_source = SOURCE_MANUAL
        inputs = await _read_json_inputs(request)
    else:
        raise UnsupportedMediaTypeError(content_type)

    parse_errors: list[ImportRowError] = list(getattr(request.state, "csv_parse_errors", []))
    if not inputs and not parse_errors:
        raise ImportBadRequestError("Import batch is empty; supply at least one quote.")

    _normalise_sources(inputs)
    inputs, pre_errors = _reject_non_finite(inputs)
    if not overwrite_feed_values:
        inputs, feed_errors = await _protect_feed_values(engine, inputs)
        pre_errors.extend(feed_errors)

    report = (
        await import_user_quotes(engine, inputs, default_source=default_source)
        if inputs
        else ImportReport()
    )
    # Fold parse-stage and pre-check errors into the report so the caller
    # sees one per-row error list.
    extra_errors = parse_errors + pre_errors
    if extra_errors:
        report.errors.extend(extra_errors)
        report.skipped += len(extra_errors)
        report.errors.sort(key=lambda e: e.row)

    if report.imported:
        await clear_quote_cache(request.app)

    _log.info(
        "orchestrator.market_data_import",
        uid=ctx.uid,
        default_source=default_source,
        imported=report.imported,
        skipped=report.skipped,
    )
    return _report_to_response(report, source=default_source)
