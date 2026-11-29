"""Error responses shared by the eight pricing routes.

The pricing routes answer one condition with one status and one ``code`` on
every product; the product is reported in ``details[].product`` rather than in
the code. This module holds the codes for conditions that are not tied to one
product, and the mapping of translation failures (bad market objects, dates
that do not match) to them.

Codes (all HTTP 422 unless noted):

* ``pricing_as_of_mismatch`` — a dated market object (value curve with pillar
  dates, calibrated equity vol slices) is used at another ``as_of``; details
  name the entity, its date and ``as_of``.
* ``invalid_market_input`` — a market object carries a field the pricer cannot
  use (unknown enum name, wrong JSON type, unknown tenor unit, a model without
  its parameters); details name the entity, the field, the value and the
  allowed names.
* ``engine_pricing_failed`` — the engine accepted the request but QuantLib
  could not price it with these inputs (a bootstrap that does not converge, a
  schedule that ends before it starts); the engine's text is in
  ``details[0].engine_message``. Retrying the same request cannot succeed.

Product codes that predate this table (``<product>_curve_resolution_failed``,
``<product>_quote_resolution_failed``, ...) are unchanged; the portal reads
them.
"""

from __future__ import annotations

from typing import Any, Final

from fastapi import HTTPException, status

from quantra_orchestrator.pricing._translator import (
    AsOfMismatchError,
    ModelTranslationError,
    TranslationError,
)

PRICING_AS_OF_MISMATCH_CODE: Final[str] = "pricing_as_of_mismatch"
INVALID_MARKET_INPUT_CODE: Final[str] = "invalid_market_input"
ENGINE_PRICING_FAILED_CODE: Final[str] = "engine_pricing_failed"


class PricingError(HTTPException):
    """A 4xx with a stable ``code`` and structured ``details`` (shared by all routes)."""

    def __init__(
        self,
        *,
        code: str,
        message: str,
        details: list[dict[str, Any]] | None = None,
        status_code: int = status.HTTP_422_UNPROCESSABLE_CONTENT,
    ) -> None:
        super().__init__(status_code=status_code, detail=message)
        self.code = code
        self.details: list[dict[str, Any]] | None = details


def as_of_mismatch_error(exc: AsOfMismatchError, *, product: str) -> PricingError:
    return PricingError(
        code=PRICING_AS_OF_MISMATCH_CODE,
        message=exc.reason,
        details=[{**d, "product": product} for d in (exc.details or [{}])],
    )


def market_input_error(exc: TranslationError, *, product: str) -> PricingError:
    """A translation failure no product-specific code covers (models, ...)."""

    reason = getattr(exc, "reason", None) or str(exc)
    raw_details = getattr(exc, "details", None) or [{}]
    return PricingError(
        code=INVALID_MARKET_INPUT_CODE,
        message=str(reason),
        details=[{**d, "product": product} for d in raw_details],
    )


def map_generic_translation_error(exc: TranslationError, *, product: str) -> PricingError | None:
    """The shared mapping for translation failures with a product-neutral code.

    Returns ``None`` when the failure belongs to a product-specific code (the
    caller maps it).
    """

    if isinstance(exc, AsOfMismatchError):
        return as_of_mismatch_error(exc, product=product)
    if isinstance(exc, ModelTranslationError):
        return market_input_error(exc, product=product)
    return None


__all__ = [
    "ENGINE_PRICING_FAILED_CODE",
    "INVALID_MARKET_INPUT_CODE",
    "PRICING_AS_OF_MISMATCH_CODE",
    "PricingError",
    "as_of_mismatch_error",
    "map_generic_translation_error",
    "market_input_error",
]
