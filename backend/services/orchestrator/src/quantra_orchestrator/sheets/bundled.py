"""The option sheets bundled with the orchestrator package (seed sources only).

``quantra_orchestrator/data/option_sheets/`` holds the two sheets converted
from published papers (``tools/make_ah_sheet.py``, ``tools/make_dax_sheet.py``;
citations in ``index.json`` and the folder README) and ``index.json``, the
catalogue (``tools/make_example_index.py``). The five synthetic catalogue
entries are not stored: :func:`load_document` generates them on demand with
:mod:`quantra_orchestrator.sheets.generator` (model prices + a hand-set
observation layer; needs QuantLib) on the flat rates of their profile, at
the generator's default date. Nothing here is vendor data.

They are not served by any route. ``scripts/seed_option_sheets.py`` (0.7.4):

* seeds the two published sheets (``POST /v1/option-sheets``, body
  :func:`seed_payload`) linked to the two curves of :data:`SEED_CURVES` (the
  published discounting of each paper, seeded as value curves);
* GENERATES the synthetic sheets (``POST /v1/option-sheets/generate``, body
  :func:`generate_payload`, recipes :data:`SYNTHETIC_RECIPES`) on the
  deployment's seeded USD curve (a dated copy of it), so they share a date
  with that curve.

Everything is idempotent by name.
"""

from __future__ import annotations

import json
from functools import lru_cache
from importlib import resources
from importlib.resources.abc import Traversable
from typing import Any, Final

BUNDLED_PACKAGE: Final[str] = "quantra_orchestrator.data"
BUNDLED_DIR: Final[str] = "option_sheets"
INDEX_FILE: Final[str] = "index.json"

#: The catalogue fields of ``index.json``.
CATALOGUE_FIELDS: Final[tuple[str, ...]] = (
    "id",
    "name",
    "kind",
    "description",
    "source",
    "citation",
    "license",
    "as_of_date",
    "spot",
    "lines",
    "expiries",
    "strike_min",
    "strike_max",
    "underlying_id",
    "rates",
    "filter",
)

#: Quote currency of the bundled sheets that are not USD (the entity default).
_CURRENCY: Final[dict[str, str]] = {"dax_sepp_2002": "EUR"}

#: ``_provenance`` keys of a synthetic sheet copied into the entity provenance.
_SYNTHETIC_PROVENANCE_KEYS: Final[tuple[str, ...]] = (
    "generator",
    "model",
    "regime",
    "seed",
    "parameters",
    "imitates",
    "defects",
)


def bundled_dir() -> Traversable:
    return resources.files(BUNDLED_PACKAGE).joinpath(BUNDLED_DIR)


@lru_cache(maxsize=1)
def load_catalogue() -> tuple[dict[str, Any], ...]:
    """The entries of ``index.json`` (read once per process)."""

    doc = json.loads(bundled_dir().joinpath(INDEX_FILE).read_text(encoding="utf-8"))
    return tuple({k: e.get(k) for k in CATALOGUE_FIELDS} for e in doc["examples"])


def find_entry(sheet_id: str) -> dict[str, Any] | None:
    for item in load_catalogue():
        if item["id"] == sheet_id:
            return item
    return None


def load_document(sheet_id: str) -> dict[str, Any]:
    """The sheet of a catalogued id (``{as_of_date, spot, sheet, ...}``).

    Published sheets are read from the package; synthetic ones are generated
    (QuantLib needed, a second or two the first time, then cached). Only ids
    listed in ``index.json`` are accepted, so the id never becomes a path a
    caller controls.
    """

    if find_entry(sheet_id) is None:
        raise KeyError(sheet_id)
    if sheet_id in SYNTHETIC_RECIPES:
        from quantra_orchestrator.sheets import generator  # noqa: PLC0415 - optional QuantLib

        text = generator.catalogue_sheet(sheet_id)[0]
    else:
        text = bundled_dir().joinpath(f"{sheet_id}.json").read_text(encoding="utf-8")
    doc: dict[str, Any] = json.loads(text)
    return doc


#: The USD curve the synthetic sheets are generated on (``seed_demo_entities.py``).
SEED_USD_CURVE_NAME: Final[str] = "USD Treasury (public, daily)"

#: Synthetic sheets: catalogue id -> (profile, regime, seed, defects) of
#: ``POST /v1/option-sheets/generate`` (the recipes of the bundled files).
SYNTHETIC_RECIPES: Final[dict[str, tuple[str, str, int, bool]]] = {
    "synthetic_index_a_calm": ("index_a", "calm", 101, False),
    "synthetic_index_a_stressed": ("index_a", "stressed", 102, False),
    "synthetic_index_b": ("index_b", "calm", 201, False),
    "synthetic_index_c": ("index_c", "calm", 301, False),
    "synthetic_broken": ("index_a", "calm", 101, True),
}

_VALUE_POINT_CONVENTIONS: Final[dict[str, str]] = {
    # Pillars on the published dates exactly (no calendar roll).
    "calendar": "NullCalendar",
    "business_day_convention": "Unadjusted",
    "compounding": "Continuous",
    "frequency": "Annual",
}


def _zero_curve(
    name: str, currency: str, reference: str, nodes: list[tuple[str, float]], description: str
) -> dict[str, Any]:
    return {
        "name": name,
        "currency": currency,
        "day_counter": "Actual365Fixed",
        "reference_date": reference,
        "points": [
            {
                "point_type": "ZeroRatePoint",
                "point": {"date": d, "zero_rate": z, **_VALUE_POINT_CONVENTIONS},
            }
            for d, z in nodes
        ],
        "body": {
            "role": "discount",
            "bootstrap_trait": "InterpolatedZero",
            "interpolator": "Linear",
            "description": description,
        },
    }


def _published_curves() -> dict[str, dict[str, Any]]:
    """catalogue id -> ``POST /v1/curves`` body of the curve its paper discounts with."""

    ah = find_entry("andreasen_huge_2010")
    dax = find_entry("dax_sepp_2002")
    assert ah is not None
    assert dax is not None
    dax_nodes = [(n["date"], float(n["zero_rate"])) for n in dax["rates"]["discount"]["nodes"]]
    return {
        "andreasen_huge_2010": _zero_curve(
            "Andreasen-Huge 2010 flat 0%",
            "USD",
            "2010-03-01",
            [("2010-03-01", 0.0), ("2040-03-01", 0.0)],
            "Zero rates and dividends as in Andreasen & Huge (2010), Volatility "
            "interpolation, Risk: the paper prices its SPX example with r = q = 0. "
            "A flat 0 % continuous zero curve from 2010-03-01.",
        ),
        "dax_sepp_2002": _zero_curve(
            "DAX 2002 zero curve (Sepp)",
            "EUR",
            "2002-11-05",
            dax_nodes,
            "The 8 published zero rates of Sepp's DAX example (2002-11-05; the QuantLib "
            "Heston calibration set), continuous Actual365Fixed, linear in zero rate; "
            "the first node repeats the 13-day rate at the reference date.",
        ),
    }


#: Published sheet id -> its curve's name (the curve bodies: :func:`seed_curves`).
PUBLISHED_CURVE_NAMES: Final[dict[str, str]] = {
    "andreasen_huge_2010": "Andreasen-Huge 2010 flat 0%",
    "dax_sepp_2002": "DAX 2002 zero curve (Sepp)",
}


def seed_curves() -> list[dict[str, Any]]:
    """The ``POST /v1/curves`` bodies of the published sheets' curves."""

    return list(_published_curves().values())


def seed_payload(sheet_id: str, discount_curve_id: str | None = None) -> dict[str, Any]:
    """The ``POST /v1/option-sheets`` body that seeds one bundled sheet (file as is)."""

    entry = find_entry(sheet_id)
    if entry is None:
        raise KeyError(sheet_id)
    doc = load_document(sheet_id)
    provenance: dict[str, Any] = {
        "source": entry["source"],
        "license": entry["license"],
        "note": entry["description"],
    }
    if entry.get("citation"):
        provenance["citation"] = entry["citation"]
    prov_block = doc.get("_provenance")
    if isinstance(prov_block, dict):
        for key in _SYNTHETIC_PROVENANCE_KEYS:
            if prov_block.get(key) is not None:
                provenance[key] = prov_block[key]
    return {
        "name": entry["name"],
        "kind": entry["kind"],
        "currency": _CURRENCY.get(sheet_id, "USD"),
        "sheet_json": {k: doc[k] for k in ("as_of_date", "spot", "sheet")},
        "provenance": provenance,
        "filter": entry.get("filter"),
        "discount_curve_id": discount_curve_id,
    }


def generate_payload(sheet_id: str, discount_curve_id: str) -> dict[str, Any]:
    """The ``POST /v1/option-sheets/generate`` body of one synthetic catalogue entry."""

    entry = find_entry(sheet_id)
    if entry is None or sheet_id not in SYNTHETIC_RECIPES:
        raise KeyError(sheet_id)
    profile, regime, seed, defects = SYNTHETIC_RECIPES[sheet_id]
    return {
        "name": entry["name"],
        "profile": profile,
        "regime": regime,
        "seed": seed,
        "defects": defects,
        "discount_curve_id": discount_curve_id,
    }


def published_ids() -> list[str]:
    return [str(e["id"]) for e in load_catalogue() if e["kind"] == "published"]


def synthetic_ids() -> list[str]:
    return [str(e["id"]) for e in load_catalogue() if e["id"] in SYNTHETIC_RECIPES]


__all__ = [
    "CATALOGUE_FIELDS",
    "PUBLISHED_CURVE_NAMES",
    "SEED_USD_CURVE_NAME",
    "SYNTHETIC_RECIPES",
    "bundled_dir",
    "find_entry",
    "generate_payload",
    "load_catalogue",
    "load_document",
    "published_ids",
    "seed_curves",
    "seed_payload",
    "synthetic_ids",
]
