"""Typed 422s for the IR-vol utility routes (``api/vol_tools.py``).

Each subclass pins a stable ``code`` and carries structured ``details``; the
global handler (:mod:`quantra_orchestrator.errors`) renders both into the
envelope. Codes are append-only:

* ``vol_tool_invalid_request`` — a body the routes cannot interpret (bad
  ``as_of_date``, ``kind`` and ``payload_type`` disagreeing, a query whose
  ``surface_type`` does not match the surface it samples, no curves).
* ``vol_tool_surface_unsupported`` — a surface kind / shape the vol tools do
  not translate (``OptionletVolSpec``; ``BlackVolSpec`` other than Constant,
  e.g. ``SurfaceFromPrices``). Never misrouted to another translator.
* ``vol_tool_quote_resolution_failed`` — one or more quote ids (curve points,
  vol base, vol grid cells, ``pricing.quotes``) are not in market data at the
  request's ``as_of_date``; each detail names where the quote is used (for a
  grid cell: surface, grid field and cell coordinates).
* ``vol_tool_surface_invalid_cell`` — a vol grid cell carries neither a
  numeric value nor a quote id (never sent to the engine as 0).
* ``vol_tool_translation_failed`` — the shared translator rejected the
  curves / surfaces / indices (its message is kept verbatim).
"""

from __future__ import annotations

from typing import Any, Final

from fastapi import HTTPException, status

VOL_TOOL_INVALID_REQUEST_CODE: Final[str] = "vol_tool_invalid_request"
VOL_TOOL_SURFACE_UNSUPPORTED_CODE: Final[str] = "vol_tool_surface_unsupported"
VOL_TOOL_QUOTE_RESOLUTION_FAILED_CODE: Final[str] = "vol_tool_quote_resolution_failed"
VOL_TOOL_SURFACE_INVALID_CELL_CODE: Final[str] = "vol_tool_surface_invalid_cell"
VOL_TOOL_TRANSLATION_FAILED_CODE: Final[str] = "vol_tool_translation_failed"


class _VolTool422(HTTPException):
    code: str = ""

    def __init__(self, *, reason: str, details: list[dict[str, Any]] | None = None) -> None:
        super().__init__(status_code=status.HTTP_422_UNPROCESSABLE_CONTENT, detail=reason)
        self.details: list[dict[str, Any]] | None = details


class VolToolInvalidRequestError(_VolTool422):
    code = VOL_TOOL_INVALID_REQUEST_CODE


class VolToolSurfaceUnsupportedError(_VolTool422):
    code = VOL_TOOL_SURFACE_UNSUPPORTED_CODE


class VolToolQuoteResolutionFailedError(_VolTool422):
    code = VOL_TOOL_QUOTE_RESOLUTION_FAILED_CODE


class VolToolSurfaceInvalidCellError(_VolTool422):
    code = VOL_TOOL_SURFACE_INVALID_CELL_CODE


class VolToolTranslationFailedError(_VolTool422):
    code = VOL_TOOL_TRANSLATION_FAILED_CODE


__all__ = [
    "VOL_TOOL_INVALID_REQUEST_CODE",
    "VOL_TOOL_QUOTE_RESOLUTION_FAILED_CODE",
    "VOL_TOOL_SURFACE_INVALID_CELL_CODE",
    "VOL_TOOL_SURFACE_UNSUPPORTED_CODE",
    "VOL_TOOL_TRANSLATION_FAILED_CODE",
    "VolToolInvalidRequestError",
    "VolToolQuoteResolutionFailedError",
    "VolToolSurfaceInvalidCellError",
    "VolToolSurfaceUnsupportedError",
    "VolToolTranslationFailedError",
]
