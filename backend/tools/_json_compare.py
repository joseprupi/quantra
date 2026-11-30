"""Compare a regenerated JSON document with the committed one, floats with a tolerance.

The ``--check`` mode of the sheet generators (``make_dax_sheet.py``,
``make_ah_sheet.py``) used to compare the JSON text byte for byte. The prices
come from ``math.erfc`` / ``exp`` / ``log``, whose last bits may differ between
C libraries, so the text can differ on another platform while the sheet is
the same. This module compares the parsed documents instead: same structure,
keys, strings, booleans, ints, nulls and list lengths exactly; floats equal
within a tight relative tolerance with a tiny absolute floor near zero.

The tools run as scripts (``python tools/make_dax_sheet.py``), so their own
directory is on ``sys.path`` and they import this module as ``_json_compare``.
"""

from __future__ import annotations

import math

REL_TOL = 1e-12
ABS_TOL = 1e-12


def first_difference(
    expected: object,
    actual: object,
    *,
    rel_tol: float = REL_TOL,
    abs_tol: float = ABS_TOL,
    path: str = "$",
) -> str | None:
    """Return the JSON path and reason of the first difference, or ``None`` if equal."""

    if isinstance(expected, float) and isinstance(actual, float):
        return _float_difference(expected, actual, rel_tol, abs_tol, path)
    if type(expected) is not type(actual):
        return f"{path}: type {type(expected).__name__} != {type(actual).__name__}"
    header = _container_difference(expected, actual, path)
    if header is not None:
        return header
    if isinstance(expected, dict) and isinstance(actual, dict):
        pairs = [(f"{path}.{k}", v, actual[k]) for k, v in expected.items()]
    elif isinstance(expected, list) and isinstance(actual, list):
        pairs = [
            (f"{path}[{i}]", e, a) for i, (e, a) in enumerate(zip(expected, actual, strict=True))
        ]
    else:
        return None if expected == actual else f"{path}: {expected!r} != {actual!r}"
    for sub, e, a in pairs:
        diff = first_difference(e, a, rel_tol=rel_tol, abs_tol=abs_tol, path=sub)
        if diff is not None:
            return diff
    return None


def _float_difference(
    expected: float, actual: float, rel_tol: float, abs_tol: float, path: str
) -> str | None:
    if math.isnan(expected) or math.isnan(actual):
        same = math.isnan(expected) and math.isnan(actual)
    else:
        same = math.isclose(expected, actual, rel_tol=rel_tol, abs_tol=abs_tol)
    return None if same else f"{path}: {expected!r} != {actual!r}"


def _container_difference(expected: object, actual: object, path: str) -> str | None:
    """Keys (and their order) of two dicts, or lengths of two lists."""

    if isinstance(expected, dict) and isinstance(actual, dict) and list(expected) != list(actual):
        missing = [k for k in expected if k not in actual]
        extra = [k for k in actual if k not in expected]
        if missing or extra:
            return f"{path}: keys differ (missing {missing}, extra {extra})"
        return f"{path}: key order differs"
    if isinstance(expected, list) and isinstance(actual, list) and len(expected) != len(actual):
        return f"{path}: list length {len(expected)} != {len(actual)}"
    return None
