"""``/v1/option-quotes`` — listed-option quote sheets for the equity-vol chain.

The first step of quotes → forwards → surface: the engine's
``OptionQuoteSheet`` for one underlying on one date, built server-side.

* ``GET  /v1/option-quotes/underlyings`` — what ``md.option_eod_quotes`` holds:
  per underlying, the quote dates and per date the roots (with row counts and
  the expiry range).
* ``GET  /v1/option-quotes/sheet`` — the sheet for (underlying, quote_date,
  snapshot ``eod`` | ``1545``, optional root, optional ``min_days_to_expiry``)
  with the spot, in order: a given ``spot`` > the rows' underlying bid/ask mid
  > the stored daily index close at the quote date
  (:mod:`quantra_orchestrator.md.index_closes`; the file ships 0 for ^NDX /
  ^RUT / ^DJX) > 422 naming the series and the backfill command; in the engine
  converter's mapping
  (:mod:`quantra_orchestrator.md.option_quotes`).
* ``POST /v1/option-quotes/sheet/parse`` — the same output from a PASTED or
  uploaded sheet: a CSV in the engine converter's input format, or the engine
  JSON (a bare ``OptionQuoteSheet`` or the converter's ``{as_of_date, spot,
  sheet}`` output). For users without the licensed table; the portal then
  saves it as an ``app.option_sheets`` entity (``POST /v1/option-sheets``,
  :mod:`quantra_orchestrator.api.option_sheets`).

LICENSED DATA. ``md.option_eod_quotes`` holds licensed option quotes (internal
use only; migration md/0011). The table is read through its own role
``option_quotes_ro`` (md/0012, DSN ``POSTGRES_DSN_OPTION_QUOTES``) that can
read nothing else; without that DSN the sheet route answers 503, the
``/underlyings`` probe answers 200 with ``available: false``, and the
platform has no path to the rows. Every response carries ``licensed`` +
``source`` + ``license`` so the portal labels the data (generic labels:
the table's own ``source`` / ``license`` values are mapped by
:func:`public_source_label` / :func:`public_license_label`, never echoed), and
``Cache-Control: no-store`` so nothing caches it beyond the session. No
quote is logged or written anywhere by these routes.
"""

from __future__ import annotations

from collections.abc import Callable, Mapping, Sequence
from datetime import date
from typing import Annotated, Any, Final, Literal

import structlog
from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response, status
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncEngine

from quantra_common.auth.context import AuthContext
from quantra_common.engine_client.fb_json import FbJsonError, from_json
from quantra_common.md_client import MdClient
from quantra_orchestrator.auth.dependencies import get_auth_context
from quantra_orchestrator.md.cache import TtlBoundedQuoteCache
from quantra_orchestrator.md.index_closes import (
    IndexCloseUnavailableError,
    resolve_index_close,
    spot_index_series,
)
from quantra_orchestrator.md.option_quotes import (
    SPOT_GIVEN,
    BuiltSheet,
    SheetBuildError,
    SpotUnavailableError,
    build_sheet,
    build_sheet_from_csv,
    validate_quote_lines,
)
from quantra_orchestrator.settings import OrchestratorSettings, get_orchestrator_settings

_log = structlog.get_logger(__name__)

router = APIRouter(prefix="/v1/option-quotes", tags=["option-quotes"])

OPTION_QUOTES_UNAVAILABLE_CODE: Final[str] = "option_quotes_unavailable"
OPTION_QUOTES_NOT_FOUND_CODE: Final[str] = "option_quotes_not_found"
OPTION_QUOTES_INVALID_CODE: Final[str] = "option_quotes_invalid"

TABLE: Final[str] = "md.option_eod_quotes"
_NO_STORE: Final[str] = "no-store"
_PASTED_SOURCE: Final[str] = "pasted"

#: What a response says for the table's rows, whatever the stored vendor value.
LICENSED_SOURCE_LABEL: Final[str] = "licensed option-quote table"
LICENSED_LICENSE_LABEL: Final[str] = "internal use"


def public_source_label(value: object) -> str:
    """The ``source`` a response shows for a table row (never the stored value)."""

    del value  # every row of the table is licensed data; one generic label
    return LICENSED_SOURCE_LABEL


def public_license_label(value: object) -> str:
    """The ``license`` a response shows for a table row (never the stored value)."""

    del value
    return LICENSED_LICENSE_LABEL


def _public_labels(raw: object, label: Callable[[object], str]) -> str:
    """Map a stored value or a ``', '``-joined aggregate to the distinct public labels."""

    parts = [p.strip() for p in str(raw or "").split(",") if p.strip()] or [""]
    return ", ".join(sorted({label(p) for p in parts}))


# The vendor EOD columns the sheet builder reads (never the whole row).
_SHEET_COLUMNS: Final[tuple[str, ...]] = (
    "underlying_symbol",
    "quote_date",
    "root",
    "expiration",
    "strike",
    "option_type",
    "trade_volume",
    "open_interest",
    "bid_eod",
    "ask_eod",
    "bid_1545",
    "ask_1545",
    "underlying_bid_eod",
    "underlying_ask_eod",
    "underlying_bid_1545",
    "underlying_ask_1545",
)


class OptionQuotesUnavailableError(HTTPException):
    code: Final[str] = OPTION_QUOTES_UNAVAILABLE_CODE

    def __init__(self) -> None:
        super().__init__(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=(
                "Listed-option quotes are not available on this deployment "
                "(POSTGRES_DSN_OPTION_QUOTES is not set). Paste a sheet instead "
                "(POST /v1/option-quotes/sheet/parse)."
            ),
        )


class OptionQuotesNotFoundError(HTTPException):
    code: Final[str] = OPTION_QUOTES_NOT_FOUND_CODE

    def __init__(self, detail: str) -> None:
        super().__init__(status_code=status.HTTP_404_NOT_FOUND, detail=detail)


class OptionQuotesInvalidError(HTTPException):
    code: Final[str] = OPTION_QUOTES_INVALID_CODE

    def __init__(self, detail: str, details: list[dict[str, Any]] | None = None) -> None:
        super().__init__(status_code=status.HTTP_422_UNPROCESSABLE_CONTENT, detail=detail)
        self.details = details


def get_option_quotes_engine(request: Request) -> AsyncEngine:
    """The ``option_quotes_ro`` engine, or 503 when the deployment has none."""

    engine: AsyncEngine | None = getattr(request.app.state, "option_quotes_engine", None)
    if engine is None:
        raise OptionQuotesUnavailableError()
    return engine


def get_optional_md_client(request: Request) -> MdClient | None:
    """The lifespan ``MdClient`` or ``None`` (only the spot fallback needs it)."""

    client = getattr(request.app.state, "md_client", None)
    return client if isinstance(client, MdClient) else None


def get_optional_md_cache(request: Request) -> TtlBoundedQuoteCache | None:
    cache = getattr(request.app.state, "md_cache", None)
    return cache if isinstance(cache, TtlBoundedQuoteCache) else None


def default_underlying_id(symbol: str) -> str:
    """``^SPX`` → ``SPX``: the engine id a sheet references by default."""

    return symbol.lstrip("^") or symbol


# ---------------------------------------------------------------------------
# Table reads (shared with the calibration routes)
# ---------------------------------------------------------------------------


async def read_sheet_rows(
    engine: AsyncEngine,
    *,
    underlying: str,
    quote_date: date,
    root: str | None,
) -> tuple[list[dict[str, Any]], list[str], list[str]]:
    """The rows of one (underlying, date[, root]) + the distinct source / license."""

    sql = (
        f"SELECT {', '.join(_SHEET_COLUMNS)}, source, license FROM {TABLE} "  # noqa: S608
        "WHERE underlying_symbol = :underlying AND quote_date = :quote_date"
    )
    params: dict[str, Any] = {"underlying": underlying, "quote_date": quote_date}
    if root is not None:
        sql += " AND root = :root"
        params["root"] = root
    # Deterministic order: the first row seeds the spot (converter rule).
    sql += " ORDER BY root, expiration, strike, option_type"
    async with engine.connect() as conn:
        result = await conn.execute(text(sql), params)
        rows = [dict(r) for r in result.mappings()]
    sources = sorted({str(r.pop("source")) for r in rows})
    licenses = sorted({str(r.pop("license")) for r in rows})
    return rows, sources, licenses


async def build_table_sheet(
    engine: AsyncEngine,
    *,
    underlying: str,
    quote_date: date,
    snapshot: str,
    root: str | None,
    min_days_to_expiry: int | None,
    underlying_id: str | None,
    spot: float | None,
    spot_from: str | None = None,
    md_client: MdClient | None = None,
    index_series: Mapping[str, str] | None = None,
    md_cache: TtlBoundedQuoteCache | None = None,
) -> dict[str, Any]:
    """Build the sheet of the table rows; the response body of ``GET /sheet``.

    Spot: ``spot`` (labelled ``spot_from``, default ``given``) > the rows'
    underlying bid/ask mid > the index close of ``index_series[underlying]``
    dated ``quote_date`` (read through ``md_client``) > 422.
    """

    rows, sources, licenses = await read_sheet_rows(
        engine, underlying=underlying, quote_date=quote_date, root=root
    )
    if not rows:
        raise OptionQuotesNotFoundError(
            f"No option quotes for {underlying!r} on {quote_date.isoformat()}"
            + (f" with root {root!r}" if root else "")
            + "."
        )
    common: dict[str, Any] = {
        "snapshot": snapshot,
        "root": root,
        "quote_date": quote_date.isoformat(),
        "underlying_id": underlying_id or default_underlying_id(underlying),
        "min_days_to_expiry": min_days_to_expiry,
        "source_name": TABLE,
    }
    try:
        try:
            built = build_sheet(
                rows, _SHEET_COLUMNS, spot=spot, spot_from=spot_from or SPOT_GIVEN, **common
            )
        except SpotUnavailableError:
            close = await resolve_index_close(
                md_client,
                underlying=underlying,
                quote_date=quote_date,
                series_map=index_series if index_series is not None else spot_index_series(None),
                cache=md_cache,
            )
            built = build_sheet(
                rows, _SHEET_COLUMNS, spot=close.value, spot_from=close.label, **common
            )
    except IndexCloseUnavailableError as exc:
        raise OptionQuotesInvalidError(str(exc), details=[exc.details]) from exc
    except SheetBuildError as exc:
        raise OptionQuotesInvalidError(str(exc)) from exc
    # Never echo the table's stored vendor values: generic public labels only.
    return with_licence(
        built,
        licensed=True,
        sources=sorted({public_source_label(v) for v in sources}),
        licenses=sorted({public_license_label(v) for v in licenses}),
    )


def with_licence(
    built: BuiltSheet, *, licensed: bool, sources: Sequence[str], licenses: Sequence[str]
) -> dict[str, Any]:
    body = built.as_dict()
    body["licensed"] = licensed
    body["source"]["source"] = ", ".join(sources)
    body["source"]["license"] = ", ".join(licenses)
    body["source"]["licensed"] = licensed
    return body


async def read_availability(engine: AsyncEngine) -> list[dict[str, Any]]:
    """One row per (underlying, quote_date, root) with counts and the expiry range."""

    sql = (
        "SELECT underlying_symbol, quote_date, root, count(*) AS rows, "  # noqa: S608
        "min(expiration) AS first_expiry, max(expiration) AS last_expiry, "
        "count(DISTINCT expiration) AS expiries, "
        "string_agg(DISTINCT source, ', ') AS source, "
        "string_agg(DISTINCT license, ', ') AS license "
        f"FROM {TABLE} GROUP BY underlying_symbol, quote_date, root "
        "ORDER BY underlying_symbol, quote_date, root"
    )
    async with engine.connect() as conn:
        result = await conn.execute(text(sql))
        return [dict(r) for r in result.mappings()]


# ---------------------------------------------------------------------------
# Routes
# ---------------------------------------------------------------------------


@router.get(
    "/underlyings",
    summary="Underlyings and quote dates available in the option-quote table",
    description=(
        "Also the probe for the table: on a deployment without one "
        "(``POSTGRES_DSN_OPTION_QUOTES`` unset) it answers 200 with "
        '``{"available": false, "licensed": false, "items": [], "reason": ...}`` '
        "so a client can hide the feature without an error. The sheet routes "
        "still answer 503 ``option_quotes_unavailable`` there."
    ),
)
async def list_underlyings(
    request: Request,
    response: Response,
    _ctx: AuthContext = Depends(get_auth_context),
) -> dict[str, Any]:
    engine: AsyncEngine | None = getattr(request.app.state, "option_quotes_engine", None)
    response.headers["Cache-Control"] = _NO_STORE
    if engine is None:
        return {
            "available": False,
            "licensed": False,
            "items": [],
            "reason": (
                "No option-quote table is configured on this deployment "
                "(POSTGRES_DSN_OPTION_QUOTES is not set). Use saved option sheets."
            ),
        }
    rows = await read_availability(engine)
    items: dict[str, dict[str, Any]] = {}
    for r in rows:
        symbol = str(r["underlying_symbol"])
        item = items.setdefault(
            symbol,
            {
                "underlying": symbol,
                "underlying_id": default_underlying_id(symbol),
                "quote_dates": [],
            },
        )
        day = r["quote_date"].isoformat()
        if not item["quote_dates"] or item["quote_dates"][-1]["quote_date"] != day:
            item["quote_dates"].append({"quote_date": day, "roots": []})
        item["quote_dates"][-1]["roots"].append(
            {
                "root": r["root"],
                "rows": int(r["rows"]),
                "expiries": int(r["expiries"]),
                "first_expiry": r["first_expiry"].isoformat(),
                "last_expiry": r["last_expiry"].isoformat(),
                "source": _public_labels(r["source"], public_source_label),
                "license": _public_labels(r["license"], public_license_label),
            }
        )
    return {"available": True, "licensed": True, "items": list(items.values())}


@router.get(
    "/sheet",
    summary="Build an OptionQuoteSheet from the option-quote table",
)
async def get_sheet(
    *,
    response: Response,
    underlying: Annotated[str, Query(min_length=1, description="e.g. ``^SPX``")],
    quote_date: Annotated[date, Query(description="YYYY-MM-DD")],
    snapshot: Annotated[Literal["eod", "1545"], Query()] = "eod",
    root: Annotated[str | None, Query(description="e.g. ``SPX`` (not ``SPXW``)")] = None,
    min_days_to_expiry: Annotated[int | None, Query(ge=0)] = None,
    underlying_id: Annotated[str | None, Query(description="Engine id; default ``SPX``")] = None,
    spot: Annotated[float | None, Query(gt=0)] = None,
    _ctx: AuthContext = Depends(get_auth_context),
    engine: AsyncEngine = Depends(get_option_quotes_engine),
    md_client: MdClient | None = Depends(get_optional_md_client),
    md_cache: TtlBoundedQuoteCache | None = Depends(get_optional_md_cache),
    settings: OrchestratorSettings = Depends(get_orchestrator_settings),
) -> dict[str, Any]:
    body = await build_table_sheet(
        engine,
        underlying=underlying,
        quote_date=quote_date,
        snapshot=snapshot,
        root=root,
        min_days_to_expiry=min_days_to_expiry,
        underlying_id=underlying_id,
        spot=spot,
        md_client=md_client,
        index_series=spot_index_series(settings.option_spot_index_series),
        md_cache=md_cache,
    )
    response.headers["Cache-Control"] = _NO_STORE
    return body


class SheetParseRequest(BaseModel):
    """A pasted / uploaded sheet: ``csv`` text OR engine JSON (``sheet``)."""

    model_config = ConfigDict(extra="forbid")

    csv: str | None = Field(
        default=None,
        description="CSV in the engine converter's input format (option EOD export columns).",
    )
    sheet: dict[str, Any] | None = Field(
        default=None,
        description=(
            "Engine JSON: a bare ``OptionQuoteSheet`` or the converter output "
            "``{as_of_date, spot, sheet}``."
        ),
    )
    snapshot: Literal["eod", "1545"] = "eod"
    root: str | None = None
    quote_date: date | None = None
    underlying_id: str | None = None
    spot: float | None = Field(default=None, gt=0)
    min_days_to_expiry: int | None = Field(default=None, ge=0)


@router.post(
    "/sheet/parse",
    summary="Turn a pasted CSV or engine-JSON sheet into an OptionQuoteSheet",
)
async def parse_sheet(
    payload: SheetParseRequest,
    response: Response,
    _ctx: AuthContext = Depends(get_auth_context),
) -> dict[str, Any]:
    if (payload.csv is None) == (payload.sheet is None):
        raise OptionQuotesInvalidError("Give exactly one of ``csv`` or ``sheet``.")
    if payload.csv is not None:
        try:
            built = build_sheet_from_csv(
                payload.csv,
                snapshot=payload.snapshot,
                spot=payload.spot,
                root=payload.root,
                quote_date=payload.quote_date.isoformat() if payload.quote_date else None,
                underlying_id=payload.underlying_id,
                min_days_to_expiry=payload.min_days_to_expiry,
                source_name="pasted csv",
            )
        except SheetBuildError as exc:
            raise OptionQuotesInvalidError(str(exc)) from exc
    else:
        assert payload.sheet is not None
        built = built_from_json(payload, payload.sheet)
    response.headers["Cache-Control"] = _NO_STORE
    return with_licence(built, licensed=False, sources=[_PASTED_SOURCE], licenses=[])


def built_from_json(
    payload: SheetParseRequest, doc: dict[str, Any], *, spot_from_document: str = "pasted spot"
) -> BuiltSheet:
    """The parse-route reading of an engine-JSON sheet (bare or ``{as_of_date, spot, sheet}``).

    Validates the sheet against the engine's ``OptionQuoteSheet`` schema
    (422 ``option_quotes_invalid`` naming the path); ``spot_from_document``
    labels a spot read from the document.
    """

    wrapped = isinstance(doc.get("sheet"), dict)
    sheet = dict(doc["sheet"]) if wrapped else dict(doc)
    if payload.underlying_id:
        sheet["underlying_id"] = payload.underlying_id
    try:
        from_json("OptionQuoteSheet", sheet)
    except FbJsonError as exc:
        raise OptionQuotesInvalidError(
            f"Not an OptionQuoteSheet: {exc}", details=[{"path": exc.path}]
        ) from exc
    problems = validate_quote_lines(sheet)
    if problems:
        raise OptionQuotesInvalidError(
            f"{len(problems)} quote line(s) unreadable (first: line {problems[0]['line']}: "
            f"{problems[0]['reason']})",
            details=problems,
        )
    as_of = payload.quote_date.isoformat() if payload.quote_date else doc.get("as_of_date")
    if not isinstance(as_of, str) or not as_of:
        raise OptionQuotesInvalidError("Give ``quote_date`` (the sheet's as-of date).")
    try:
        date.fromisoformat(as_of[:10])
    except ValueError as exc:
        raise OptionQuotesInvalidError(
            f"as_of_date {as_of!r} is not a YYYY-MM-DD date.", details=[{"path": "as_of_date"}]
        ) from exc
    spot_value = payload.spot
    spot_from = SPOT_GIVEN
    if spot_value is None and wrapped and isinstance(doc.get("spot"), dict):
        raw = doc["spot"].get("value")
        if isinstance(raw, (int, float)) and not isinstance(raw, bool) and raw > 0:
            spot_value, spot_from = float(raw), spot_from_document
    if spot_value is None:
        raise OptionQuotesInvalidError("Give ``spot`` (the sheet carries no underlying price).")
    if payload.min_days_to_expiry is not None:
        cutoff = date.fromisoformat(as_of[:10])
        kept = [
            q
            for q in sheet.get("quotes", [])
            if (date.fromisoformat(str(q["expiry"])[:10]) - cutoff).days
            >= payload.min_days_to_expiry
        ]
        sheet["quotes"] = kept
    quotes = sheet.get("quotes", [])
    if not quotes:
        raise OptionQuotesInvalidError("The sheet has no quote lines.")
    underlying = str(sheet["underlying_id"])
    return BuiltSheet(
        as_of_date=as_of[:10],
        spot={
            "id": f"{underlying}_SPOT",
            "kind": "Price",
            "value": spot_value,
            "quote_type": "Curve",
        },
        sheet=sheet,
        source={
            "file": "pasted json",
            "lines": len(quotes),
            "expiries": sorted({str(q["expiry"]) for q in quotes}),
            "min_days_to_expiry": payload.min_days_to_expiry,
            "spot_from": spot_from,
        },
    )


__all__ = [
    "LICENSED_LICENSE_LABEL",
    "LICENSED_SOURCE_LABEL",
    "OPTION_QUOTES_INVALID_CODE",
    "OPTION_QUOTES_NOT_FOUND_CODE",
    "OPTION_QUOTES_UNAVAILABLE_CODE",
    "SheetParseRequest",
    "build_table_sheet",
    "built_from_json",
    "default_underlying_id",
    "get_option_quotes_engine",
    "get_optional_md_cache",
    "get_optional_md_client",
    "public_license_label",
    "public_source_label",
    "router",
    "with_licence",
]
