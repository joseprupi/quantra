"""Typed errors of the equity-vol routes (``api/equity_vol.py``).

Codes are append-only:

* ``equity_vol_invalid_request`` (422) — an engine block (``sheet``,
  ``filter``, ``forwards``, ``output_grid``, ``svi``, ``ssvi``, ``checks``,
  ``simulation``, ``bands``, a dividend-curve spec, a surface payload) does not
  fit the engine schema (``details`` name the JSON path), or the request
  contradicts itself (``as_of_date`` vs the sheet's date, a spot series
  without a value).
* ``equity_vol_surface_unsupported`` (422) — the surface under test is not an
  equity Black vol (``BlackVolSpec`` / ``SviVolSpec`` / ``SsviVolSpec``).
* ``equity_vol_not_found`` (404) — a saved curve or vol surface the request
  references does not exist for the caller.

The engine's own rejections keep their mapping (``engine_invalid_request``
422 with the engine text); option-quote problems are ``option_quotes_*``.
"""

from __future__ import annotations

from typing import Any, Final

from fastapi import HTTPException, status

EQUITY_VOL_INVALID_REQUEST_CODE: Final[str] = "equity_vol_invalid_request"
EQUITY_VOL_SURFACE_UNSUPPORTED_CODE: Final[str] = "equity_vol_surface_unsupported"
EQUITY_VOL_NOT_FOUND_CODE: Final[str] = "equity_vol_not_found"


class _EquityVolError(HTTPException):
    code: str = ""
    status_code_default: int = status.HTTP_422_UNPROCESSABLE_CONTENT

    def __init__(self, *, reason: str, details: list[dict[str, Any]] | None = None) -> None:
        super().__init__(status_code=self.status_code_default, detail=reason)
        self.details: list[dict[str, Any]] | None = details


class EquityVolInvalidRequestError(_EquityVolError):
    code = EQUITY_VOL_INVALID_REQUEST_CODE


class EquityVolSurfaceUnsupportedError(_EquityVolError):
    code = EQUITY_VOL_SURFACE_UNSUPPORTED_CODE


class EquityVolSurfaceNotFoundError(_EquityVolError):
    code = EQUITY_VOL_NOT_FOUND_CODE
    status_code_default = status.HTTP_404_NOT_FOUND


__all__ = [
    "EQUITY_VOL_INVALID_REQUEST_CODE",
    "EQUITY_VOL_NOT_FOUND_CODE",
    "EQUITY_VOL_SURFACE_UNSUPPORTED_CODE",
    "EquityVolInvalidRequestError",
    "EquityVolSurfaceNotFoundError",
    "EquityVolSurfaceUnsupportedError",
]
