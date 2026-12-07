"""``/v1/option-sheets`` — listed-option quote sheets as a market-data entity.

A sheet is the engine's ``OptionQuoteSheet`` for one underlying on one date
plus its spot (the converter body ``{as_of_date, spot, sheet}``), stored in
``app.option_sheets`` (migrations app/0017, app/0018) with the summary the list
shows, its provenance, the curves it is read with BY REFERENCE
(``discount_curve_id`` / ``dividend_curve_id``: ``app.curves`` rows of the
caller, checked on every write) and the quote filter the Vol Workbench
prefills (``filter``). Owner-scoped,
soft delete + restore, ``app.entity_versions`` snapshots via the generic
repository (``X-Change-Reason`` accepted on every write).

Routes:

* ``GET    /v1/option-sheets`` — summaries (never the sheet), filters ``kind``
  / ``underlying``, ``sort`` (``-updated_at`` default), ``limit`` / ``offset``.
* ``POST   /v1/option-sheets`` — create from exactly one of ``csv`` (converter
  CSV), ``sheet_json`` (engine JSON, bare or ``{as_of_date, spot, sheet}``) or
  ``from_parse`` (a ``POST /v1/option-quotes/sheet/parse`` response).
* ``POST   /v1/option-sheets/generate`` — a ``synthetic`` sheet from the
  in-service generator, priced on the discount factors of
  ``discount_curve_id`` (read through the platform's own curve translation +
  the engine) and dated at that curve's reference date; flat
  ``dividend_yield`` (profile default). 503
  ``option_sheets_generator_unavailable`` without QuantLib.
* ``GET    /v1/option-sheets/{id}`` — the full entity incl. ``sheet``.
* ``GET    /v1/option-sheets/{id}/sheet`` — the parse-route body (what the
  workbench loads) + ``option_sheet`` (the summary: curve ids / filter prefill).
* ``GET    /v1/option-sheets/{id}/export`` (also ``POST .../download``) — a
  JSON file that ``POST /v1/option-sheets`` (``sheet_json``) re-imports.
* ``PATCH  /v1/option-sheets/{id}`` — ``name``, ``provenance.note``,
  ``filter``, ``discount_curve_id``, ``dividend_curve_id`` (the sheet never
  changes; an edit is a new sheet).
* ``DELETE /v1/option-sheets/{id}``, ``POST /v1/option-sheets/{id}:restore``,
  ``GET /v1/option-sheets/{id}/versions[/{n}]``.

Errors (standard error envelope): 422 ``option_sheet_invalid`` (parse errors, with
``details`` naming CSV lines / quote lines / schema paths; a curve ref that
does not exist / is not the caller's / is deleted, or a pricing curve in
another currency, with ``details[].path`` = the field), 422
``option_sheet_too_large`` (> 16 MB), 404 ``not_found``, 409 ``name_conflict``,
503 ``option_sheets_generator_unavailable``.

Swaption quote cubes (kind ``swaption_cube``, migration app/0029): created
from ``cube`` (expiries x tenors x strikes as spreads from the ATM forward,
a vol per node, ``null`` = no quote; ATM only = one strike 0). Stored as
``{as_of_date, cube}``; the summary has no spot, ``underlying_id`` = the swap
index id, ``lines`` = quoted nodes. ``GET .../{id}/sheet`` returns
``{kind: "swaption_cube", as_of_date, cube, option_sheet}``. The equity
routes never read a cube.

Licensed data: no route here creates kind ``licensed_copy``, and a parse
response marked ``licensed`` is refused. The licensed table stays behind
``/v1/option-quotes`` (in-memory only).
"""

from __future__ import annotations

import asyncio
import datetime as _dt
import json
import math
import urllib.parse
from datetime import date, datetime
from typing import Annotated, Any, Final, Literal
from uuid import UUID

import structlog
from fastapi import APIRouter, Depends, Header, HTTPException, Query, Response, status
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy.ext.asyncio import AsyncEngine

from quantra_common.auth.context import AuthContext
from quantra_common.engine_client import EngineClient
from quantra_common.md_client import MdClient
from quantra_orchestrator.api.option_quotes import (
    OptionQuotesInvalidError,
    SheetParseRequest,
    built_from_json,
    with_licence,
)
from quantra_orchestrator.auth.dependencies import get_auth_context
from quantra_orchestrator.data.engines import get_app_ro_engine, get_app_rw_engine
from quantra_orchestrator.data.repository import CrudRepository
from quantra_orchestrator.data.routers import decode_change_reason
from quantra_orchestrator.data.schemas import (
    EntityVersionDetail,
    EntityVersionList,
    EntityVersionSummary,
    PageMeta,
)
from quantra_orchestrator.data.specs import OPTION_SHEETS_SPEC
from quantra_orchestrator.engine import get_engine_client
from quantra_orchestrator.md import get_md_client
from quantra_orchestrator.md.option_quotes import (
    BuiltSheet,
    SheetBuildError,
    build_sheet_from_csv,
    validate_quote_lines,
)
from quantra_orchestrator.sheets import curve_dfs
from quantra_orchestrator.sheets import generator as sheet_generator

_log = structlog.get_logger(__name__)

router = APIRouter(prefix="/v1/option-sheets", tags=["data:option-sheets"])

OPTION_SHEET_INVALID_CODE: Final[str] = "option_sheet_invalid"
OPTION_SHEET_TOO_LARGE_CODE: Final[str] = "option_sheet_too_large"
GENERATOR_UNAVAILABLE_CODE: Final[str] = "option_sheets_generator_unavailable"

#: Size cap of one stored sheet (the ``{as_of_date, spot, sheet}`` JSON).
MAX_SHEET_BYTES: Final[int] = 16 * 1024 * 1024
DEFAULT_LIMIT: Final[int] = 50
MAX_LIMIT: Final[int] = 200
MAX_REPORTED_LINES: Final[int] = 50

#: The kind of a swaption quote cube (every other kind is an equity option sheet).
SWAPTION_CUBE_KIND: Final[str] = "swaption_cube"
#: Kinds a route may create. ``licensed_copy`` is reserved (never on a public install).
CREATABLE_KINDS: Final[tuple[str, ...]] = (
    "synthetic",
    "published",
    "uploaded",
    "pasted",
    "edited",
    SWAPTION_CUBE_KIND,
)
ALL_KINDS: Final[tuple[str, ...]] = (*CREATABLE_KINDS, "licensed_copy")
#: Most nodes of one swaption cube.
MAX_CUBE_NODES: Final[int] = 20_000

#: ``sort`` values → (column, descending).
SORTS: Final[dict[str, tuple[str, bool]]] = {
    "name": ("name", False),
    "-name": ("name", True),
    "updated_at": ("updated_at", False),
    "-updated_at": ("updated_at", True),
    "created_at": ("created_at", False),
    "-created_at": ("created_at", True),
    "as_of_date": ("as_of_date", False),
    "-as_of_date": ("as_of_date", True),
    "lines": ("lines", False),
    "-lines": ("lines", True),
}

#: The summary columns (everything but ``sheet``).
_SUMMARY_COLUMNS: Final[tuple[str, ...]] = tuple(
    c for c in OPTION_SHEETS_SPEC.projection_columns if c != "sheet"
)

_CHANGE_REASON_DESCRIPTION: Final[str] = (
    "Optional human-readable reason for this change. Recorded immutably in the "
    "sheet's audit trail (``GET .../{sheet_id}/versions``)."
)
SYNTHETIC_SOURCE: Final[str] = "Quantra synthetic sheet (generated in the service); no market data"
SYNTHETIC_LICENSE: Final[str] = "synthetic (Quantra)"

# One generation at a time per process: QuantLib keeps a global evaluation date.
_GENERATOR_SLOTS: asyncio.Semaphore | None = None


def _generator_slots() -> asyncio.Semaphore:
    global _GENERATOR_SLOTS  # noqa: PLW0603 - lazy per-process singleton
    if _GENERATOR_SLOTS is None:
        _GENERATOR_SLOTS = asyncio.Semaphore(1)
    return _GENERATOR_SLOTS


# ---------------------------------------------------------------------------
# Errors
# ---------------------------------------------------------------------------


class OptionSheetInvalidError(HTTPException):
    code: Final[str] = OPTION_SHEET_INVALID_CODE

    def __init__(self, detail: str, details: list[dict[str, Any]] | None = None) -> None:
        super().__init__(status_code=status.HTTP_422_UNPROCESSABLE_CONTENT, detail=detail)
        self.details = details or None


class OptionSheetTooLargeError(HTTPException):
    code: Final[str] = OPTION_SHEET_TOO_LARGE_CODE

    def __init__(self, size: int) -> None:
        super().__init__(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail=(
                f"The sheet is {size / 1024 / 1024:.1f} MB; the limit is "
                f"{MAX_SHEET_BYTES // (1024 * 1024)} MB per sheet. Narrow it (one root, "
                "min_days_to_expiry, fewer expiries) and save again."
            ),
        )
        self.details = [{"bytes": size, "limit_bytes": MAX_SHEET_BYTES}]


class GeneratorUnavailableHTTPError(HTTPException):
    code: Final[str] = GENERATOR_UNAVAILABLE_CODE

    def __init__(self, reason: str) -> None:
        super().__init__(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=(
                "The synthetic sheet generator is not available on this deployment "
                f"({reason}). Upload or paste a sheet instead."
            ),
        )


# ---------------------------------------------------------------------------
# Models (the shared contract)
# ---------------------------------------------------------------------------


_DISCOUNT_CURVE_DESCRIPTION: Final[str] = (
    "The discounting curve the sheet is read with: an ``app.curves`` id of the caller "
    "(checked on write). The Vol Workbench preselects it in the Forwards step."
)
_DIVIDEND_CURVE_DESCRIPTION: Final[str] = (
    "The dividend curve of the underlying, when one is known: an ``app.curves`` id of "
    "the caller (checked on write). Usually absent: the workbench fits the implied one."
)


class SheetFilter(BaseModel):
    """The quote filter the workbench prefills (engine defaults when absent)."""

    model_config = ConfigDict(extra="forbid")

    max_relative_spread: float | None = Field(default=None, gt=0)
    min_quotes_per_expiry: int | None = Field(default=None, ge=1)


class Provenance(BaseModel):
    """Where the sheet comes from. Extra keys (``imitates``, ``defects``, ...) kept."""

    model_config = ConfigDict(extra="allow")

    source: str = Field(min_length=1)
    license: str = Field(min_length=1)
    citation: str | None = None
    generator: str | None = None
    model: str | None = None
    regime: str | None = None
    seed: int | None = None
    parameters: dict[str, Any] | None = None
    note: str | None = None


class CubePeriod(BaseModel):
    model_config = ConfigDict(extra="forbid")

    n: int = Field(ge=0)
    unit: Literal["Days", "Weeks", "Months", "Years"]


class SwaptionCube(BaseModel):
    """A swaption quote cube: vols[expiry][tenor][strike] (``null`` = no quote)."""

    model_config = ConfigDict(extra="forbid")

    as_of_date: date
    swap_index_id: str = Field(
        min_length=1, description="The swap index the quotes are on (e.g. EUR_SWAP_6M)."
    )
    volatility_type: Literal["Normal", "Lognormal", "ShiftedLognormal"]
    displacement: float | None = Field(default=None, ge=0)
    strike_kind: Literal["SpreadFromATM", "Absolute"] = "SpreadFromATM"
    expiries: list[CubePeriod] = Field(min_length=1)
    tenors: list[CubePeriod] = Field(min_length=1)
    strikes: list[float] = Field(
        min_length=1,
        description=(
            "Strike axis in rate units: spreads from the ATM forward (0 = ATM) or absolute."
        ),
    )
    vols: list[list[list[float | None]]] = Field(
        description="Decimal vols [expiry][tenor][strike]; null where there is no quote."
    )
    note: str | None = None


class OptionSheetCreate(BaseModel):
    """Create from exactly one of ``csv`` / ``sheet_json`` / ``from_parse`` / ``cube``."""

    model_config = ConfigDict(extra="forbid")

    name: str = Field(min_length=1)
    kind: str = Field(
        default="uploaded",
        description="synthetic|published|uploaded|pasted|edited|swaption_cube (``cube`` only)",
    )
    cube: SwaptionCube | None = Field(
        default=None, description="A swaption quote cube (kind ``swaption_cube``)."
    )
    csv: str | None = Field(default=None, description="CSV in the engine converter's format.")
    sheet_json: dict[str, Any] | None = Field(
        default=None,
        description="Engine JSON: a bare OptionQuoteSheet or ``{as_of_date, spot, sheet}``.",
    )
    from_parse: dict[str, Any] | None = Field(
        default=None, description="A POST /v1/option-quotes/sheet/parse response body."
    )
    # Parse options (as on POST /v1/option-quotes/sheet/parse).
    snapshot: Literal["eod", "1545"] = "eod"
    root: str | None = None
    quote_date: date | None = None
    underlying_id: str | None = None
    spot: float | None = Field(default=None, gt=0)
    min_days_to_expiry: int | None = Field(default=None, ge=0)
    currency: str = Field(default="USD", pattern=r"^[A-Z]{3}$")
    provenance: Provenance | None = None
    filter: SheetFilter | None = None
    discount_curve_id: UUID | None = Field(default=None, description=_DISCOUNT_CURVE_DESCRIPTION)
    dividend_curve_id: UUID | None = Field(default=None, description=_DIVIDEND_CURVE_DESCRIPTION)


class OptionSheetGenerate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: str = Field(min_length=1)
    profile: Literal["index_a", "index_b", "index_c"]
    regime: Literal["calm", "stressed"]
    seed: int = Field(ge=0, le=2**31 - 1)
    defects: bool = False
    discount_curve_id: UUID = Field(
        description=(
            "The curve the sheet is priced on (an ``app.curves`` id of the caller in the "
            "sheet's currency). Its discount factors come from the engine through the "
            "same translation every route uses; the sheet is dated at its reference_date "
            "and stores this id."
        )
    )
    dividend_yield: float | None = Field(
        default=None,
        ge=-0.5,
        le=0.5,
        description=(
            "Flat continuous dividend yield the prices carry (default: the profile's, "
            "index_a 1.3 %, index_b 0.7 %, index_c 1.5 %). Stored in "
            "``provenance.parameters.dividend_yield``; the sheet gets no dividend curve "
            "(the workbench fits the implied one)."
        ),
    )
    currency: str = Field(
        default="USD",
        pattern=r"^[A-Z]{3}$",
        description="The sheet's currency; the pricing curve must be in it.",
    )


class ProvenanceNote(BaseModel):
    model_config = ConfigDict(extra="forbid")

    note: str | None = None


class OptionSheetUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: str | None = Field(default=None, min_length=1)
    provenance: ProvenanceNote | None = None
    filter: SheetFilter | None = None
    discount_curve_id: UUID | None = Field(default=None, description=_DISCOUNT_CURVE_DESCRIPTION)
    dividend_curve_id: UUID | None = Field(default=None, description=_DIVIDEND_CURVE_DESCRIPTION)


class OptionSheetSummary(BaseModel):
    """The entity without its sheet (list rows, write responses)."""

    id: UUID
    name: str
    kind: str
    underlying_id: str
    as_of_date: date
    spot: float | None = Field(description="Underlying spot (null for a swaption cube).")
    spot_from: str | None
    currency: str
    lines: int
    expiries: int
    strike_min: float
    strike_max: float
    provenance: dict[str, Any]
    discount_curve_id: UUID | None
    dividend_curve_id: UUID | None
    filter: dict[str, Any] | None
    created_at: datetime
    updated_at: datetime
    version: int


class OptionSheetDetail(OptionSheetSummary):
    """The full entity with its ``sheet``.

    ``{as_of_date, spot, sheet}`` (engine JSON), or ``{as_of_date, cube}`` for a
    swaption cube.
    """

    sheet: dict[str, Any]


class OptionSheetPage(BaseModel):
    items: list[OptionSheetSummary]
    page: PageMeta


# ---------------------------------------------------------------------------
# Building the stored row
# ---------------------------------------------------------------------------


def _validate_quote_lines(sheet: dict[str, Any]) -> None:
    """Refuse a sheet with unusable quote lines (same rules on every input path)."""

    problems = validate_quote_lines(sheet)
    if problems:
        raise OptionSheetInvalidError(
            f"{len(problems)} quote line(s) unreadable (first: line {problems[0]['line']}: "
            f"{problems[0]['reason']})",
            details=problems,
        )


def _parse_options(payload: OptionSheetCreate) -> SheetParseRequest:
    return SheetParseRequest(
        snapshot=payload.snapshot,
        root=payload.root,
        quote_date=payload.quote_date,
        underlying_id=payload.underlying_id,
        spot=payload.spot,
        min_days_to_expiry=payload.min_days_to_expiry,
    )


def _from_json(opts: SheetParseRequest, doc: dict[str, Any], spot_label: str) -> BuiltSheet:
    inner = doc.get("sheet") if isinstance(doc.get("sheet"), dict) else doc
    if isinstance(inner, dict):
        _validate_quote_lines(inner)
    try:
        return built_from_json(opts, doc, spot_from_document=spot_label)
    except OptionQuotesInvalidError as exc:
        raise OptionSheetInvalidError(str(exc.detail), details=exc.details) from exc


def build_from_create(payload: OptionSheetCreate) -> tuple[BuiltSheet, dict[str, Any] | None]:
    """The parsed sheet + the parse ``source`` block (provenance defaults)."""

    given = [k for k in ("csv", "sheet_json", "from_parse") if getattr(payload, k) is not None]
    if len(given) != 1:
        raise OptionSheetInvalidError(
            "Give exactly one of ``csv``, ``sheet_json``, ``from_parse`` or ``cube``"
            + (f" (got {', '.join(given)})." if given else ".")
        )
    opts = _parse_options(payload)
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
                source_name="uploaded csv",
            )
        except SheetBuildError as exc:
            raise OptionSheetInvalidError(str(exc), details=exc.details) from exc
        _validate_quote_lines(built.sheet)
        return built, built.source
    if payload.sheet_json is not None:
        return _from_json(opts, payload.sheet_json, "sheet"), None
    parsed = payload.from_parse
    assert parsed is not None
    source = parsed.get("source") if isinstance(parsed.get("source"), dict) else {}
    if parsed.get("licensed") or (source or {}).get("licensed"):
        raise OptionSheetInvalidError(
            "Licensed option quotes cannot be saved as a sheet (internal use only; "
            "the licensed table stays in memory)."
        )
    for key in ("as_of_date", "spot", "sheet"):
        if key not in parsed:
            raise OptionSheetInvalidError(
                f"``from_parse`` is not a parse response: missing ``{key}``.",
                details=[{"path": f"from_parse.{key}"}],
            )
    label = str((source or {}).get("spot_from") or "parse")
    doc = {k: parsed[k] for k in ("as_of_date", "spot", "sheet")}
    return _from_json(opts, doc, label), source


def _stored_document(built: BuiltSheet) -> dict[str, Any]:
    return {"as_of_date": built.as_of_date, "spot": built.spot, "sheet": built.sheet}


def _check_size(doc: dict[str, Any]) -> None:
    size = len(json.dumps(doc, separators=(",", ":")).encode())
    if size > MAX_SHEET_BYTES:
        raise OptionSheetTooLargeError(size)


def row_values(
    built: BuiltSheet,
    *,
    name: str,
    kind: str,
    currency: str,
    provenance: dict[str, Any],
    quote_filter: dict[str, Any] | None,
    discount_curve_id: UUID | None = None,
    dividend_curve_id: UUID | None = None,
) -> dict[str, Any]:
    """The ``app.option_sheets`` columns of a parsed sheet (summary computed here)."""

    doc = _stored_document(built)
    _check_size(doc)
    quotes = built.sheet["quotes"]
    strikes = [float(q["strike"]) for q in quotes]
    try:
        as_of_date = date.fromisoformat(str(built.as_of_date)[:10])
    except ValueError as exc:
        raise OptionSheetInvalidError(
            f"as_of_date {built.as_of_date!r} is not a YYYY-MM-DD date.",
            details=[{"path": "as_of_date"}],
        ) from exc
    return {
        "name": name,
        "kind": kind,
        "underlying_id": str(built.sheet["underlying_id"]),
        "as_of_date": as_of_date,
        "spot": float(built.spot["value"]),
        "spot_from": built.source.get("spot_from"),
        "currency": currency,
        "lines": len(quotes),
        "expiries": len({str(q["expiry"]) for q in quotes}),
        "strike_min": min(strikes),
        "strike_max": max(strikes),
        "provenance": provenance,
        "quote_filter": quote_filter,
        "discount_curve_id": str(discount_curve_id) if discount_curve_id else None,
        "dividend_curve_id": str(dividend_curve_id) if dividend_curve_id else None,
        "sheet": doc,
    }


def _cube_axis_problems(cube: SwaptionCube) -> list[dict[str, Any]]:
    """Strike axis and displacement problems of a cube."""

    problems: list[dict[str, Any]] = []
    for i in range(1, len(cube.strikes)):
        if not cube.strikes[i] > cube.strikes[i - 1]:
            problems.append(
                {"path": f"cube.strikes[{i}]", "reason": "strikes must be strictly increasing"}
            )
            break
    if cube.volatility_type == "ShiftedLognormal" and cube.displacement is None:
        problems.append(
            {"path": "cube.displacement", "reason": "a shifted lognormal cube needs a displacement"}
        )
    return problems


def _smile_problems(
    smile: list[float | None], path: str, nk: int
) -> tuple[list[dict[str, Any]], int]:
    """Problems of one (expiry, tenor) smile and its count of quoted nodes."""

    if len(smile) != nk:
        return [{"path": path, "reason": f"{len(smile)} vols for {nk} strikes"}], 0
    problems: list[dict[str, Any]] = []
    quoted = 0
    for k, v in enumerate(smile):
        if v is None:
            continue
        if math.isfinite(v) and v > 0:
            quoted += 1
        else:
            problems.append({"path": f"{path}[{k}]", "reason": "a vol must be > 0"})
    return problems, quoted


def _cube_problems(cube: SwaptionCube) -> list[dict[str, Any]]:
    """Shape and value problems of a cube (empty = valid)."""

    ne, nt, nk = len(cube.expiries), len(cube.tenors), len(cube.strikes)
    if ne * nt * nk > MAX_CUBE_NODES:
        return [{"path": "cube", "reason": f"{ne * nt * nk} nodes; the limit is {MAX_CUBE_NODES}"}]
    problems = _cube_axis_problems(cube)
    if len(cube.vols) != ne:
        problems.append(
            {"path": "cube.vols", "reason": f"{len(cube.vols)} expiry rows for {ne} expiries"}
        )
        return problems
    quoted = 0
    for i, row in enumerate(cube.vols):
        if len(row) != nt:
            problems.append(
                {"path": f"cube.vols[{i}]", "reason": f"{len(row)} tenor rows for {nt} tenors"}
            )
            continue
        for j, smile in enumerate(row):
            found, n = _smile_problems(smile, f"cube.vols[{i}][{j}]", nk)
            problems.extend(found)
            quoted += n
    if not problems and quoted == 0:
        problems.append({"path": "cube.vols", "reason": "no quoted node"})
    return problems


def cube_row_values(
    cube: SwaptionCube,
    *,
    name: str,
    currency: str,
    provenance: dict[str, Any],
    discount_curve_id: UUID | None = None,
) -> dict[str, Any]:
    """The ``app.option_sheets`` columns of a swaption cube (summary computed here)."""

    problems = _cube_problems(cube)
    if problems:
        raise OptionSheetInvalidError(
            f"The swaption cube is not usable: {problems[0]['path']}: {problems[0]['reason']}"
            + (f" (and {len(problems) - 1} more)" if len(problems) > 1 else ""),
            details=problems[:MAX_REPORTED_LINES],
        )
    doc = {"as_of_date": cube.as_of_date.isoformat(), "cube": cube.model_dump(mode="json")}
    _check_size(doc)
    lines = sum(1 for row in cube.vols for smile in row for v in smile if v is not None)
    return {
        "name": name,
        "kind": SWAPTION_CUBE_KIND,
        "underlying_id": cube.swap_index_id,
        "as_of_date": cube.as_of_date,
        "spot": None,
        "spot_from": None,
        "currency": currency,
        "lines": lines,
        "expiries": len(cube.expiries),
        "strike_min": min(cube.strikes),
        "strike_max": max(cube.strikes),
        "provenance": provenance,
        "quote_filter": None,
        "discount_curve_id": str(discount_curve_id) if discount_curve_id else None,
        "dividend_curve_id": None,
        "sheet": doc,
    }


def _default_provenance(kind: str, source: dict[str, Any] | None) -> dict[str, Any]:
    src = source or {}
    origin = src.get("source") or src.get("file")
    if origin:
        return {
            "source": str(origin),
            "license": str(src.get("license") or "unknown (user supplied)"),
        }
    return {"source": f"{kind} by the user", "license": "unknown (user supplied)"}


def _dump_model(model: BaseModel | None) -> dict[str, Any] | None:
    return model.model_dump(mode="json", exclude_none=True) if model is not None else None


def _summary(row: dict[str, Any], version: int) -> OptionSheetSummary:
    data = {k: row[k] for k in _SUMMARY_COLUMNS if k in row and k != "quote_filter"}
    data["filter"] = row.get("quote_filter")
    data["version"] = version
    return OptionSheetSummary.model_validate(data)


def _detail(row: dict[str, Any], version: int) -> OptionSheetDetail:
    summary = _summary(row, version).model_dump()
    return OptionSheetDetail.model_validate({**summary, "sheet": row["sheet"]})


_CURVE_REF_FIELDS: Final[tuple[str, ...]] = ("discount_curve_id", "dividend_curve_id")


async def _load_curve_ref(
    ro: AsyncEngine, *, owner_uid: str, curve_id: UUID, path: str
) -> curve_dfs.CurveRow:
    """The referenced curve, or a 422 naming the field (missing / not yours / deleted)."""

    try:
        return await curve_dfs.load_curve_row(ro, owner_uid=owner_uid, curve_id=curve_id)
    except curve_dfs.CurveLookupError:
        raise OptionSheetInvalidError(
            f"``{path}``: curve {curve_id} does not exist (or is deleted). Pick a saved curve "
            "from GET /v1/curves.",
            details=[{"path": path, "curve_id": str(curve_id), "reason": "curve_not_found"}],
        ) from None


async def _check_curve_refs(ro: AsyncEngine, *, owner_uid: str, refs: dict[str, Any]) -> None:
    """Every non-null curve ref must be a live curve of the caller (422 otherwise)."""

    problems: list[dict[str, Any]] = []
    for path in _CURVE_REF_FIELDS:
        curve_id = refs.get(path)
        if curve_id is None:
            continue
        try:
            await _load_curve_ref(ro, owner_uid=owner_uid, curve_id=curve_id, path=path)
        except OptionSheetInvalidError as exc:
            problems.extend(exc.details or [])
    if problems:
        names = ", ".join(f"``{p['path']}`` {p['curve_id']}" for p in problems)
        raise OptionSheetInvalidError(
            f"Curve reference(s) not found: {names}. Pick saved curves from GET /v1/curves.",
            details=problems,
        )


def _repo(rw: AsyncEngine | None = None, ro: AsyncEngine | None = None) -> CrudRepository:
    return CrudRepository(OPTION_SHEETS_SPEC, rw_engine=rw, ro_engine=ro)


async def _version_of(repo: CrudRepository, owner_uid: str, sheet_id: str) -> int:
    versions = await repo.latest_versions(owner_uid=owner_uid, resource_ids=[sheet_id])
    return versions.get(sheet_id, 1)


async def _create(
    values: dict[str, Any],
    *,
    ctx: AuthContext,
    rw: AsyncEngine,
    ro: AsyncEngine,
    change_reason: str | None,
) -> OptionSheetSummary:
    repo = _repo(rw, ro)
    row = await repo.create(
        owner_uid=ctx.uid,
        values=values,
        actor_uid=ctx.uid,
        actor_email=ctx.email,
        change_reason=change_reason,
    )
    _log.info(
        "option_sheets.created",
        sheet_id=row["id"],
        kind=values["kind"],
        lines=values["lines"],
        underlying_id=values["underlying_id"],
    )
    return _summary(row, 1)


async def _create_cube(
    payload: OptionSheetCreate,
    *,
    ctx: AuthContext,
    rw: AsyncEngine,
    ro: AsyncEngine,
    change_reason: str | None,
) -> OptionSheetSummary:
    """``POST /v1/option-sheets`` with ``cube``: a swaption quote cube."""

    if payload.cube is None or payload.kind != SWAPTION_CUBE_KIND:
        raise OptionSheetInvalidError(
            "A swaption quote cube is saved with kind ``swaption_cube`` and ``cube`` together.",
            details=[{"path": "cube" if payload.cube is None else "kind"}],
        )
    others = [k for k in ("csv", "sheet_json", "from_parse") if getattr(payload, k) is not None]
    if others or payload.dividend_curve_id is not None or payload.filter is not None:
        extra = [*others, *(["dividend_curve_id"] if payload.dividend_curve_id else [])]
        extra += ["filter"] if payload.filter is not None else []
        raise OptionSheetInvalidError(
            f"A swaption cube takes no {', '.join(extra)}.",
            details=[{"path": p} for p in extra],
        )
    await _check_curve_refs(
        ro, owner_uid=ctx.uid, refs={"discount_curve_id": payload.discount_curve_id}
    )
    provenance = _dump_model(payload.provenance) or {
        "source": "swaption cube entered by the user",
        "license": "unknown (user supplied)",
    }
    values = cube_row_values(
        payload.cube,
        name=payload.name,
        currency=payload.currency,
        provenance=provenance,
        discount_curve_id=payload.discount_curve_id,
    )
    return await _create(
        values, ctx=ctx, rw=rw, ro=ro, change_reason=decode_change_reason(change_reason)
    )


# ---------------------------------------------------------------------------
# Routes
# ---------------------------------------------------------------------------

_CHANGE_REASON = Header(
    default=None, alias="X-Change-Reason", description=_CHANGE_REASON_DESCRIPTION
)


@router.get("", response_model=OptionSheetPage, summary="List option sheets (summaries)")
async def list_sheets(
    *,
    ctx: AuthContext = Depends(get_auth_context),
    ro: AsyncEngine = Depends(get_app_ro_engine),
    kind: Annotated[str | None, Query(description="Filter by kind")] = None,
    underlying: Annotated[str | None, Query(description="Filter by underlying_id")] = None,
    sort: Annotated[str, Query(description=f"One of {sorted(SORTS)}")] = "-updated_at",
    limit: Annotated[int, Query(ge=1, le=MAX_LIMIT)] = DEFAULT_LIMIT,
    offset: Annotated[int, Query(ge=0)] = 0,
) -> OptionSheetPage:
    if sort not in SORTS:
        raise OptionSheetInvalidError(f"Unknown sort {sort!r}; one of {sorted(SORTS)}.")
    if kind is not None and kind not in ALL_KINDS:
        raise OptionSheetInvalidError(f"Unknown kind {kind!r}; one of {list(ALL_KINDS)}.")
    filters: dict[str, Any] = {}
    if kind is not None:
        filters["kind"] = kind
    if underlying is not None:
        filters["underlying_id"] = underlying
    repo = _repo(ro=ro)
    rows = await repo.list(
        owner_uid=ctx.uid,
        limit=limit,
        offset=offset,
        filters=filters,
        order_by=SORTS[sort],
        columns=_SUMMARY_COLUMNS,
    )
    versions = await repo.latest_versions(
        owner_uid=ctx.uid, resource_ids=[str(r["id"]) for r in rows]
    )
    items = [_summary(r, versions.get(str(r["id"]), 1)) for r in rows]
    return OptionSheetPage(
        items=items, page=PageMeta(limit=limit, offset=offset, has_more=len(items) == limit)
    )


@router.post(
    "",
    status_code=status.HTTP_201_CREATED,
    response_model=OptionSheetSummary,
    summary="Save an option sheet (CSV, engine JSON or a parse response)",
)
async def create_sheet(
    payload: OptionSheetCreate,
    ctx: AuthContext = Depends(get_auth_context),
    rw: AsyncEngine = Depends(get_app_rw_engine),
    ro: AsyncEngine = Depends(get_app_ro_engine),
    change_reason: str | None = _CHANGE_REASON,
) -> OptionSheetSummary:
    if payload.kind not in CREATABLE_KINDS:
        raise OptionSheetInvalidError(
            f"kind {payload.kind!r} cannot be created; one of {list(CREATABLE_KINDS)}."
        )
    if payload.cube is not None or payload.kind == SWAPTION_CUBE_KIND:
        return await _create_cube(payload, ctx=ctx, rw=rw, ro=ro, change_reason=change_reason)
    built, source = build_from_create(payload)
    await _check_curve_refs(
        ro,
        owner_uid=ctx.uid,
        refs={f: getattr(payload, f) for f in _CURVE_REF_FIELDS},
    )
    provenance = _dump_model(payload.provenance) or _default_provenance(payload.kind, source)
    values = row_values(
        built,
        name=payload.name,
        kind=payload.kind,
        currency=payload.currency,
        provenance=provenance,
        quote_filter=_dump_model(payload.filter),
        discount_curve_id=payload.discount_curve_id,
        dividend_curve_id=payload.dividend_curve_id,
    )
    return await _create(
        values, ctx=ctx, rw=rw, ro=ro, change_reason=decode_change_reason(change_reason)
    )


@router.post(
    "/generate",
    status_code=status.HTTP_201_CREATED,
    response_model=OptionSheetSummary,
    responses={
        422: {"description": "Unknown / foreign-currency / unbuildable pricing curve."},
        503: {"description": "QuantLib is not installed in this service."},
    },
    summary="Generate and save a synthetic option sheet priced on a curve",
)
async def generate_sheet(
    *,
    payload: OptionSheetGenerate,
    ctx: AuthContext = Depends(get_auth_context),
    rw: AsyncEngine = Depends(get_app_rw_engine),
    ro: AsyncEngine = Depends(get_app_ro_engine),
    md_client: MdClient = Depends(get_md_client),
    engine_client: EngineClient = Depends(get_engine_client),
    change_reason: str | None = _CHANGE_REASON,
) -> OptionSheetSummary:
    """Price a synthetic sheet on ``discount_curve_id`` and save it.

    The curve's discount factors are read the way every route reads the curve
    (server-side quote resolution at its reference date + the shared pricing
    translator + the engine's ``BootstrapCurves`` on a daily grid), so the
    Forwards step on the same curve implies zero funding up to the quote noise.
    The sheet is dated at the curve's reference date and stores the id.
    """

    if not sheet_generator.quantlib_available():
        raise GeneratorUnavailableHTTPError("QuantLib-python is not installed")
    path = "discount_curve_id"
    curve = await _load_curve_ref(
        ro, owner_uid=ctx.uid, curve_id=payload.discount_curve_id, path=path
    )
    if curve.currency != payload.currency:
        raise OptionSheetInvalidError(
            f"``{path}``: curve {curve.name!r} is in {curve.currency or 'no currency'}, the "
            f"sheet in {payload.currency}. Pick a {payload.currency} curve.",
            details=[
                {
                    "path": path,
                    "curve_id": curve.id,
                    "reason": "currency_mismatch",
                    "curve_currency": curve.currency,
                    "sheet_currency": payload.currency,
                }
            ],
        )
    if curve.reference_date is None:
        raise OptionSheetInvalidError(
            f"``{path}``: curve {curve.name!r} has no reference_date (the sheet is dated at it).",
            details=[{"path": path, "curve_id": curve.id, "reason": "no_reference_date"}],
        )
    horizon = sheet_generator.listing_horizon(payload.profile, curve.reference_date)
    discounts = await _discounts_or_422(curve, horizon, md_client, engine_client, path)
    nodes = sheet_generator.DiscountNodes(
        reference_date=discounts.reference_date,
        discount_factors=discounts.discount_factors,
        label={
            "id": curve.id,
            "name": curve.name,
            "reference_date": curve.reference_date.isoformat(),
        },
    )
    async with _generator_slots():
        try:
            generated = await asyncio.to_thread(
                sheet_generator.generate,
                payload.profile,
                payload.regime,
                payload.seed,
                defects=payload.defects,
                discount=nodes,
                dividend_yield=payload.dividend_yield,
            )
        except sheet_generator.GeneratorUnavailableError as exc:
            raise GeneratorUnavailableHTTPError(str(exc)) from exc
        except ValueError as exc:
            raise OptionSheetInvalidError(
                f"``{path}``: {exc}", details=[{"path": path, "curve_id": curve.id}]
            ) from exc
    doc = generated.document
    prov_block: dict[str, Any] = doc["_provenance"]
    provenance: dict[str, Any] = {
        "source": SYNTHETIC_SOURCE,
        "license": SYNTHETIC_LICENSE,
        "generator": prov_block["generator"],
        "model": prov_block["model"],
        "regime": prov_block["regime"],
        "seed": prov_block["seed"],
        "parameters": {**prov_block["parameters"], "dividend_yield": generated.dividend_yield},
        "imitates": prov_block["imitates"],
        "profile": payload.profile,
        "regime_requested": payload.regime,
        "discount_curve": dict(nodes.label),
        "note": (
            f"Generated: profile {payload.profile}, regime {payload.regime}, seed "
            f"{payload.seed}{', with defects' if payload.defects else ''}; priced on curve "
            f"{curve.name!r} at {curve.reference_date.isoformat()}, flat dividend yield "
            f"{generated.dividend_yield:g}."
        ),
    }
    if "defects" in prov_block:
        provenance["defects"] = prov_block["defects"]
    built = _from_json(SheetParseRequest(), doc, "generator")
    values = row_values(
        built,
        name=payload.name,
        kind="synthetic",
        currency=payload.currency,
        provenance=provenance,
        quote_filter=generated.filter,
        discount_curve_id=payload.discount_curve_id,
    )
    return await _create(
        values, ctx=ctx, rw=rw, ro=ro, change_reason=decode_change_reason(change_reason)
    )


async def _discounts_or_422(
    curve: curve_dfs.CurveRow,
    horizon: _dt.date,
    md_client: MdClient,
    engine_client: EngineClient,
    path: str,
) -> curve_dfs.CurveDiscounts:
    """The curve's DFs to ``horizon``; a curve that cannot be built is a 422 on ``path``."""

    try:
        return await curve_dfs.curve_discounts(
            curve, horizon=horizon, md_client=md_client, engine_client=engine_client
        )
    except curve_dfs.CurveDiscountsError as exc:
        raise OptionSheetInvalidError(
            f"``{path}``: {exc.reason}",
            details=[{"path": path, **d} for d in exc.details] or [{"path": path}],
        ) from exc
    except HTTPException as exc:
        if exc.status_code != status.HTTP_422_UNPROCESSABLE_CONTENT:
            raise
        inner = getattr(exc, "code", None)
        raise OptionSheetInvalidError(
            f"``{path}``: curve {curve.name!r} cannot be built at "
            f"{curve.reference_date.isoformat() if curve.reference_date else '?'}: {exc.detail}",
            details=[
                {"path": path, "curve_id": curve.id, "reason": inner or "curve_unbuildable"},
                *(getattr(exc, "details", None) or []),
            ],
        ) from exc


@router.get(
    "/{sheet_id}",
    response_model=OptionSheetDetail,
    responses={404: {"description": "Not found / not owned / soft-deleted."}},
    summary="Fetch one option sheet (with the sheet)",
)
async def get_sheet_entity(
    sheet_id: UUID,
    ctx: AuthContext = Depends(get_auth_context),
    ro: AsyncEngine = Depends(get_app_ro_engine),
) -> OptionSheetDetail:
    repo = _repo(ro=ro)
    row = await repo.get(owner_uid=ctx.uid, resource_id=sheet_id)
    return _detail(row, await _version_of(repo, ctx.uid, str(sheet_id)))


@router.get(
    "/{sheet_id}/sheet",
    responses={404: {"description": "Not found / not owned / soft-deleted."}},
    summary="The sheet as POST /v1/option-quotes/sheet/parse returns it (+ the summary)",
)
async def get_sheet_body(
    sheet_id: UUID,
    response: Response,
    ctx: AuthContext = Depends(get_auth_context),
    ro: AsyncEngine = Depends(get_app_ro_engine),
) -> dict[str, Any]:
    """What the Vol Workbench loads: the parse-route body of the stored sheet.

    Identical to ``POST /v1/option-quotes/sheet/parse`` with ``{"sheet": <stored
    document>}`` except the provenance strings: ``source.file`` =
    ``option_sheet:<id>``, ``source.spot_from`` = the stored label,
    ``source.source`` / ``source.license`` = the entity's provenance. Adds
    ``option_sheet`` (the summary: name, kind, curve ids, filter, version). A
    swaption cube (kind ``swaption_cube``) comes back as ``{kind, as_of_date,
    cube, option_sheet}``.
    """

    repo = _repo(ro=ro)
    row = await repo.get(owner_uid=ctx.uid, resource_id=sheet_id)
    version = await _version_of(repo, ctx.uid, str(sheet_id))
    response.headers["Cache-Control"] = "private, no-store"
    if row.get("kind") == SWAPTION_CUBE_KIND:
        return {
            "kind": SWAPTION_CUBE_KIND,
            "as_of_date": row["sheet"]["as_of_date"],
            "cube": row["sheet"]["cube"],
            "option_sheet": _summary(row, version).model_dump(mode="json"),
        }
    built = _from_json(SheetParseRequest(), row["sheet"], str(row.get("spot_from") or "sheet"))
    prov = row.get("provenance") or {}
    body = with_licence(
        built,
        licensed=False,
        sources=[str(prov.get("source") or "")],
        licenses=[str(prov.get("license") or "")],
    )
    body["source"]["file"] = f"option_sheet:{sheet_id}"
    body["option_sheet"] = _summary(row, version).model_dump(mode="json")
    return body


async def _export(sheet_id: UUID, ctx: AuthContext, ro: AsyncEngine) -> Response:
    repo = _repo(ro=ro)
    row = await repo.get(owner_uid=ctx.uid, resource_id=sheet_id)
    version = await _version_of(repo, ctx.uid, str(sheet_id))
    summary = _summary(row, version).model_dump(mode="json")
    meta = {k: summary[k] for k in ("id", "name", "kind", "underlying_id", "currency", "version")}
    meta.update(
        {k: summary[k] for k in ("provenance", "filter", "discount_curve_id", "dividend_curve_id")}
    )
    doc = {"_option_sheet": meta, **row["sheet"]}
    stem = "".join(
        c if (c.isascii() and c.isalnum()) or c in "-_" else "_" for c in str(row["name"])
    )[:80]
    utf8_name = urllib.parse.quote(f"{str(row['name'])[:80]}.json", safe="")
    return Response(
        content=json.dumps(doc, indent=1),
        media_type="application/json",
        headers={
            "Content-Disposition": (
                f'attachment; filename="{stem or "option_sheet"}.json"; '
                f"filename*=UTF-8''{utf8_name}"
            ),
            "Cache-Control": "private, no-store",
        },
    )


@router.get(
    "/{sheet_id}/export",
    response_class=Response,
    responses={
        200: {"content": {"application/json": {}}, "description": "The sheet as a JSON file."},
        404: {"description": "Not found / not owned / soft-deleted."},
    },
    summary="Download the sheet as a JSON file (re-importable with sheet_json)",
)
async def export_sheet(
    sheet_id: UUID,
    ctx: AuthContext = Depends(get_auth_context),
    ro: AsyncEngine = Depends(get_app_ro_engine),
) -> Response:
    return await _export(sheet_id, ctx, ro)


@router.post(
    "/{sheet_id}/download",
    response_class=Response,
    responses={
        200: {"content": {"application/json": {}}, "description": "The sheet as a JSON file."},
        404: {"description": "Not found / not owned / soft-deleted."},
    },
    summary="Download the sheet as a JSON file (POST alias of /export)",
)
async def download_sheet(
    sheet_id: UUID,
    ctx: AuthContext = Depends(get_auth_context),
    ro: AsyncEngine = Depends(get_app_ro_engine),
) -> Response:
    return await _export(sheet_id, ctx, ro)


@router.patch(
    "/{sheet_id}",
    response_model=OptionSheetSummary,
    responses={
        404: {"description": "Not found / not owned / soft-deleted."},
        409: {"description": "Name conflict with a live sheet owned by the caller."},
    },
    summary="Rename / annotate an option sheet (name, provenance.note, filter, curve refs)",
)
async def patch_sheet(
    *,
    sheet_id: UUID,
    payload: OptionSheetUpdate,
    ctx: AuthContext = Depends(get_auth_context),
    rw: AsyncEngine = Depends(get_app_rw_engine),
    ro: AsyncEngine = Depends(get_app_ro_engine),
    change_reason: str | None = _CHANGE_REASON,
) -> OptionSheetSummary:
    repo = _repo(rw, ro)
    given = payload.model_fields_set
    updates: dict[str, Any] = {}
    if "name" in given and payload.name is not None:
        updates["name"] = payload.name
    if "provenance" in given and payload.provenance is not None:
        current = await repo.get(owner_uid=ctx.uid, resource_id=sheet_id)
        prov = dict(current.get("provenance") or {})
        if payload.provenance.note is None:
            prov.pop("note", None)
        else:
            prov["note"] = payload.provenance.note
        updates["provenance"] = prov
    if "filter" in given:
        updates["quote_filter"] = _dump_model(payload.filter)
    refs = {f: getattr(payload, f) for f in _CURVE_REF_FIELDS if f in given}
    await _check_curve_refs(ro, owner_uid=ctx.uid, refs=refs)
    for field_name, curve_id in refs.items():
        updates[field_name] = str(curve_id) if curve_id is not None else None
    row = await repo.patch(
        owner_uid=ctx.uid,
        resource_id=sheet_id,
        updates=updates,
        actor_uid=ctx.uid,
        actor_email=ctx.email,
        change_reason=decode_change_reason(change_reason),
    )
    return _summary(row, await _version_of(repo, ctx.uid, str(sheet_id)))


@router.delete(
    "/{sheet_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    response_class=Response,
    responses={404: {"description": "Not found / not owned."}},
    summary="Soft-delete an option sheet",
)
async def delete_sheet(
    sheet_id: UUID,
    ctx: AuthContext = Depends(get_auth_context),
    rw: AsyncEngine = Depends(get_app_rw_engine),
    ro: AsyncEngine = Depends(get_app_ro_engine),
    change_reason: str | None = _CHANGE_REASON,
) -> Response:
    await _repo(rw, ro).soft_delete(
        owner_uid=ctx.uid,
        resource_id=sheet_id,
        actor_uid=ctx.uid,
        actor_email=ctx.email,
        change_reason=decode_change_reason(change_reason),
    )
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post(
    "/{sheet_id}:restore",
    response_model=OptionSheetSummary,
    responses={
        404: {"description": "Not found / not owned."},
        409: {"description": "Name conflict with a live sheet owned by the caller."},
    },
    summary="Restore a soft-deleted option sheet",
)
async def restore_sheet(
    sheet_id: UUID,
    ctx: AuthContext = Depends(get_auth_context),
    rw: AsyncEngine = Depends(get_app_rw_engine),
    ro: AsyncEngine = Depends(get_app_ro_engine),
    change_reason: str | None = _CHANGE_REASON,
) -> OptionSheetSummary:
    repo = _repo(rw, ro)
    row = await repo.restore(
        owner_uid=ctx.uid,
        resource_id=sheet_id,
        actor_uid=ctx.uid,
        actor_email=ctx.email,
        change_reason=decode_change_reason(change_reason),
    )
    return _summary(row, await _version_of(repo, ctx.uid, str(sheet_id)))


@router.get(
    "/{sheet_id}/versions",
    response_model=EntityVersionList,
    responses={404: {"description": "Not found / not owned."}},
    summary="List the version history of an option sheet",
)
async def list_sheet_versions(
    sheet_id: UUID,
    ctx: AuthContext = Depends(get_auth_context),
    ro: AsyncEngine = Depends(get_app_ro_engine),
) -> EntityVersionList:
    rows = await _repo(ro=ro).list_versions(owner_uid=ctx.uid, resource_id=sheet_id)
    return EntityVersionList(items=[EntityVersionSummary.model_validate(r) for r in rows])


@router.get(
    "/{sheet_id}/versions/{version_no}",
    response_model=EntityVersionDetail,
    responses={404: {"description": "Not found / not owned / no such version."}},
    summary="Fetch one version of an option sheet (with the full snapshot)",
)
async def get_sheet_version(
    sheet_id: UUID,
    version_no: int,
    ctx: AuthContext = Depends(get_auth_context),
    ro: AsyncEngine = Depends(get_app_ro_engine),
) -> EntityVersionDetail:
    row = await _repo(ro=ro).get_version(
        owner_uid=ctx.uid, resource_id=sheet_id, version_no=version_no
    )
    return EntityVersionDetail.model_validate(row)


__all__ = [
    "GENERATOR_UNAVAILABLE_CODE",
    "MAX_SHEET_BYTES",
    "OPTION_SHEET_INVALID_CODE",
    "OPTION_SHEET_TOO_LARGE_CODE",
    "OptionSheetCreate",
    "OptionSheetDetail",
    "OptionSheetSummary",
    "build_from_create",
    "router",
    "row_values",
]
