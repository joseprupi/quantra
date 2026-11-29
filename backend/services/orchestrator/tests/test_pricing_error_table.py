"""The shared pricing error table: every pricing code has a type, one status per type."""

from __future__ import annotations

import importlib
import inspect
import re

import pytest
from fastapi import HTTPException

from quantra_orchestrator.errors import _envelope
from quantra_orchestrator.pricing.error_table import (
    ERROR_TYPE_BY_CODE,
    ERROR_TYPE_STATUS,
    error_type_for,
)

_PRODUCT_ERROR_MODULES = [
    "quantra_orchestrator.pricing.swap_ir.errors",
    "quantra_orchestrator.pricing.swaption.errors",
    "quantra_orchestrator.pricing.bonds.errors",
    "quantra_orchestrator.pricing.cds.errors",
    "quantra_orchestrator.pricing.equity_options.errors",
    "quantra_orchestrator.pricing.swaps_inflation.errors",
    "quantra_orchestrator.pricing.fx_forward.errors",
    "quantra_orchestrator.commodities.errors",
    "quantra_orchestrator.engine.errors",
]

_STATUS_RE = re.compile(r"HTTP_(\d{3})")


def _error_classes() -> list[tuple[str, int, type]]:
    out: list[tuple[str, int, type]] = []
    for name in _PRODUCT_ERROR_MODULES:
        module = importlib.import_module(name)
        for cls in vars(module).values():
            if not (inspect.isclass(cls) and issubclass(cls, HTTPException)):
                continue
            if cls.__module__ != module.__name__:
                continue
            code = getattr(cls, "code", None)
            if not isinstance(code, str) or code == "internal_error":
                continue
            statuses: set[int] = set()
            for klass in cls.__mro__:
                if klass.__module__ != module.__name__:
                    continue
                statuses |= {int(s) for s in _STATUS_RE.findall(inspect.getsource(klass))}
            assert len(statuses) == 1, (cls.__name__, statuses)
            out.append((code, statuses.pop(), cls))
    return out


def test_every_pricing_error_code_has_a_type_with_its_status() -> None:
    classes = _error_classes()
    assert len(classes) > 60
    for code, status, cls in classes:
        error_type = error_type_for(code)
        assert error_type is not None, f"{cls.__name__} ({code}) is not in the error table"
        assert ERROR_TYPE_STATUS[error_type] == status, (code, error_type, status)


def test_table_has_no_unknown_aliases() -> None:
    known = {code for code, _, _ in _error_classes()}
    for code in ERROR_TYPE_BY_CODE:
        if code in ERROR_TYPE_STATUS:
            continue
        assert code in known, f"alias {code} is not raised by any pricing error class"


@pytest.mark.parametrize(
    ("code", "expected"),
    [
        ("swap_ir_quote_resolution_failed", "quote_resolution_failed"),
        ("cds_not_found", "trade_not_found"),
        ("pricing_as_of_mismatch", "pricing_as_of_mismatch"),
        ("validation_error", None),
    ],
)
def test_envelope_carries_error_type(code: str, expected: str | None) -> None:
    envelope = _envelope(error="x", code=code, request_id="r")
    assert envelope["code"] == code
    assert envelope.get("error_type") == expected
