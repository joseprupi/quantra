"""Typed errors of the commodity routes (all ``{error, code, request_id, details}``).

=================================== ====== ==========================================
code                                status meaning
=================================== ====== ==========================================
``commodity_swap_not_found``        404    ``commodity_swap_id`` not visible to the caller
``commodity_curve_not_found``       404    a ``commodity_curve_id`` not visible
``commodity_spot_price_not_found``  404    a ``spot_price_id`` not visible
``commodity_discount_curve_not_found`` 404 a ``discount_curve_id`` (``/v1/curves``) not visible
``commodity_invalid_request``       422    a reference names nothing, two curves share a
                                           contract id, a field does not fit the engine
``commodity_currency_mismatch``     422    the curve / spot price currency differs from
                                           the discount curve's currency, or a basis
                                           curve's base is quoted in another currency
``commodity_curve_resolution_failed`` 422  a discount curve cannot be translated (quotes)
``commodity_quote_resolution_failed`` 422  a linked price (``quote_id``) has no value at
                                           the curve's as-of date: one ``details`` entry
                                           per missing row (series, date, row)
``commodity_curve_build_refused``   422    the engine refused the build (400): message
                                           verbatim, ``details`` from the engine or parsed
``commodity_curve_build_not_found`` 404    the engine's 404 on a build (unknown
                                           discounting curve), same ``details``
``commodity_swap_refused``          422    the engine refused the swap itself (engine
                                           0.17.0-commodities.4: a missing fixing, a
                                           month without a price, no common pricing
                                           day, ...): message verbatim, ``details[0]``
                                           = reason, path, the platform ``field``
``pricing_as_of_mismatch``          422    a curve / spot price dated another day
=================================== ====== ==========================================
"""

from __future__ import annotations

from typing import Any, Final

from fastapi import status

from quantra_orchestrator.pricing.errors import PricingError

PRODUCT: Final[str] = "commodity_swaps"

COMMODITY_SWAP_NOT_FOUND: Final[str] = "commodity_swap_not_found"
COMMODITY_CURVE_NOT_FOUND: Final[str] = "commodity_curve_not_found"
COMMODITY_SPOT_PRICE_NOT_FOUND: Final[str] = "commodity_spot_price_not_found"
COMMODITY_DISCOUNT_CURVE_NOT_FOUND: Final[str] = "commodity_discount_curve_not_found"
COMMODITY_INVALID_REQUEST: Final[str] = "commodity_invalid_request"
COMMODITY_CURRENCY_MISMATCH: Final[str] = "commodity_currency_mismatch"
COMMODITY_CURVE_RESOLUTION_FAILED: Final[str] = "commodity_curve_resolution_failed"
COMMODITY_QUOTE_RESOLUTION_FAILED: Final[str] = "commodity_quote_resolution_failed"
COMMODITY_CURVE_BUILD_REFUSED: Final[str] = "commodity_curve_build_refused"
COMMODITY_CURVE_BUILD_NOT_FOUND: Final[str] = "commodity_curve_build_not_found"
COMMODITY_SWAP_REFUSED: Final[str] = "commodity_swap_refused"


class _CommodityError(PricingError):
    """Base: a class-level ``code`` and ``status_code`` (one each per subclass)."""

    code: str
    http_status: int

    def __init__(self, message: str, details: list[dict[str, Any]] | None = None) -> None:
        super().__init__(
            code=self.code, message=message, details=details, status_code=self.http_status
        )


class CommoditySwapNotFoundError(_CommodityError):
    code = COMMODITY_SWAP_NOT_FOUND
    http_status = status.HTTP_404_NOT_FOUND


class CommodityCurveNotFoundError(_CommodityError):
    code = COMMODITY_CURVE_NOT_FOUND
    http_status = status.HTTP_404_NOT_FOUND


class CommoditySpotPriceNotFoundError(_CommodityError):
    code = COMMODITY_SPOT_PRICE_NOT_FOUND
    http_status = status.HTTP_404_NOT_FOUND


class CommodityDiscountCurveNotFoundError(_CommodityError):
    code = COMMODITY_DISCOUNT_CURVE_NOT_FOUND
    http_status = status.HTTP_404_NOT_FOUND


class CommodityInvalidRequestError(_CommodityError):
    code = COMMODITY_INVALID_REQUEST
    http_status = status.HTTP_422_UNPROCESSABLE_CONTENT


class CommodityCurrencyMismatchError(_CommodityError):
    code = COMMODITY_CURRENCY_MISMATCH
    http_status = status.HTTP_422_UNPROCESSABLE_CONTENT


class CommodityCurveResolutionError(_CommodityError):
    code = COMMODITY_CURVE_RESOLUTION_FAILED
    http_status = status.HTTP_422_UNPROCESSABLE_CONTENT


class CommodityQuoteResolutionError(_CommodityError):
    code = COMMODITY_QUOTE_RESOLUTION_FAILED
    http_status = status.HTTP_422_UNPROCESSABLE_CONTENT


class CommodityCurveBuildRefusedError(_CommodityError):
    code = COMMODITY_CURVE_BUILD_REFUSED
    http_status = status.HTTP_422_UNPROCESSABLE_CONTENT


class CommodityCurveBuildNotFoundError(_CommodityError):
    code = COMMODITY_CURVE_BUILD_NOT_FOUND
    http_status = status.HTTP_404_NOT_FOUND


class CommoditySwapRefusedError(_CommodityError):
    code = COMMODITY_SWAP_REFUSED
    http_status = status.HTTP_422_UNPROCESSABLE_CONTENT


_NOT_FOUND: Final[dict[str, type[_CommodityError]]] = {
    COMMODITY_SWAP_NOT_FOUND: CommoditySwapNotFoundError,
    COMMODITY_CURVE_NOT_FOUND: CommodityCurveNotFoundError,
    COMMODITY_SPOT_PRICE_NOT_FOUND: CommoditySpotPriceNotFoundError,
    COMMODITY_DISCOUNT_CURVE_NOT_FOUND: CommodityDiscountCurveNotFoundError,
}


def not_found(code: str, what: str, ref: object) -> PricingError:
    return _NOT_FOUND[code](f"{what} {ref} not found.", [{"id": str(ref), "product": PRODUCT}])


def invalid(message: str, **detail: Any) -> PricingError:  # noqa: ANN401 -- free-form detail
    return CommodityInvalidRequestError(message, [{**detail, "product": PRODUCT}])


def resolution_failed(message: str, details: list[dict[str, Any]]) -> PricingError:
    return CommodityCurveResolutionError(message, details)


def quote_resolution_failed(message: str, details: list[dict[str, Any]]) -> PricingError:
    return CommodityQuoteResolutionError(message, details)


def currency_mismatch(
    *, what: str, name: str, currency: str, curve: str, curve_currency: str, field: str
) -> PricingError:
    return CommodityCurrencyMismatchError(
        (
            f"{what} {name!r} is quoted in {currency} but its discount curve {curve!r} is a "
            f"{curve_currency} curve. Use a {currency} discount curve (no conversion is done)."
        ),
        [
            {
                "field": field,
                "currency": currency,
                "discount_curve": curve,
                "discount_curve_currency": curve_currency,
                "product": PRODUCT,
            }
        ],
    )


def base_currency_mismatch(
    *,
    name: str,
    currency: str,
    base: str,
    base_id: str | None,
    base_currency: str,
    field: str,
    what: str = "Commodity curve",
) -> PricingError:
    base_key = (
        "base_commodity_spot_price_id"
        if what == "Commodity spot price"
        else "base_commodity_curve_id"
    )
    return CommodityCurrencyMismatchError(
        (
            f"{what} {name!r} is quoted in {currency} but its base {base!r} is quoted "
            f"in {base_currency}. A basis needs a base of the same currency (no conversion "
            "is done)."
        ),
        [
            {
                "field": field,
                "currency": currency,
                "base_commodity_curve": base_id,
                base_key: base_id,
                "base_curve_name": base,
                "base_currency": base_currency,
                "product": PRODUCT,
            }
        ],
    )


def build_refused(message: str, details: dict[str, Any], *, not_found_: bool) -> PricingError:
    cls = CommodityCurveBuildNotFoundError if not_found_ else CommodityCurveBuildRefusedError
    return cls(message, [details])


def swap_refused(message: str, details: dict[str, Any]) -> PricingError:
    return CommoditySwapRefusedError(message, [details])


__all__ = [
    "COMMODITY_CURRENCY_MISMATCH",
    "COMMODITY_CURVE_BUILD_NOT_FOUND",
    "COMMODITY_CURVE_BUILD_REFUSED",
    "COMMODITY_CURVE_NOT_FOUND",
    "COMMODITY_CURVE_RESOLUTION_FAILED",
    "COMMODITY_DISCOUNT_CURVE_NOT_FOUND",
    "COMMODITY_INVALID_REQUEST",
    "COMMODITY_QUOTE_RESOLUTION_FAILED",
    "COMMODITY_SPOT_PRICE_NOT_FOUND",
    "COMMODITY_SWAP_NOT_FOUND",
    "COMMODITY_SWAP_REFUSED",
    "PRODUCT",
    "CommodityCurrencyMismatchError",
    "CommodityCurveBuildNotFoundError",
    "CommodityCurveBuildRefusedError",
    "CommodityCurveNotFoundError",
    "CommodityCurveResolutionError",
    "CommodityDiscountCurveNotFoundError",
    "CommodityInvalidRequestError",
    "CommodityQuoteResolutionError",
    "CommoditySpotPriceNotFoundError",
    "CommoditySwapNotFoundError",
    "CommoditySwapRefusedError",
    "base_currency_mismatch",
    "build_refused",
    "currency_mismatch",
    "invalid",
    "not_found",
    "quote_resolution_failed",
    "resolution_failed",
    "swap_refused",
]
