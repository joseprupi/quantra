"""``tools/_json_compare.py``: the ``--check`` comparer of the sheet generators.

The generated sheets hold prices from ``math.erfc`` / ``exp`` / ``log``, whose
last bits may differ between C libraries; ``--check`` therefore compares the
parsed JSON with a tight float tolerance instead of the text.
"""

from __future__ import annotations

import importlib.util
import math
from pathlib import Path
from types import ModuleType

TOOL = Path(__file__).resolve().parents[3] / "tools" / "_json_compare.py"


def _load() -> ModuleType:
    spec = importlib.util.spec_from_file_location("_json_compare", TOOL)
    assert spec is not None
    assert spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


DOC = {
    "as_of_date": "2010-03-01",
    "spot": {"id": "S", "value": 2772.7},
    "sheet": {"quotes": [{"strike": 1386.35, "call_bid": 1386.1, "n": 3, "flag": True}]},
}


def _with(price: float) -> dict[str, object]:
    return {
        "as_of_date": "2010-03-01",
        "spot": {"id": "S", "value": 2772.7},
        "sheet": {"quotes": [{"strike": 1386.35, "call_bid": price, "n": 3, "flag": True}]},
    }


def test_equal_documents() -> None:
    assert _load().first_difference(DOC, _with(1386.1)) is None


def test_last_digit_float_difference_passes() -> None:
    other = _with(math.nextafter(math.nextafter(1386.1, math.inf), math.inf))
    assert _load().first_difference(DOC, other) is None


def test_tiny_value_near_zero_passes_on_the_absolute_floor() -> None:
    cmp = _load().first_difference
    assert cmp({"p": 1e-15}, {"p": 3e-15}) is None


def test_relative_difference_of_1e9_fails() -> None:
    diff = _load().first_difference(DOC, _with(1386.1 * (1 + 1e-9)))
    assert diff is not None
    assert diff.startswith("$.sheet.quotes[0].call_bid:")


def test_changed_string_fails() -> None:
    other = _with(1386.1)
    other["as_of_date"] = "2010-03-02"
    assert _load().first_difference(DOC, other) == "$.as_of_date: '2010-03-01' != '2010-03-02'"


def test_missing_key_fails() -> None:
    other = _with(1386.1)
    del other["spot"]
    diff = _load().first_difference(DOC, other)
    assert diff is not None
    assert diff.startswith("$: keys differ (missing ['spot']")


def test_int_list_length_and_type_are_exact() -> None:
    cmp = _load().first_difference
    assert cmp({"n": 3}, {"n": 4}) == "$.n: 3 != 4"
    assert cmp({"n": 3}, {"n": 3.0}) == "$.n: type int != float"
    assert cmp([1, 2], [1, 2, 3]) == "$: list length 2 != 3"
