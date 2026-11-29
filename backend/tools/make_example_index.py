#!/usr/bin/env python3
"""Write ``data/option_sheets/index.json``: the catalogue of the bundled option sheets.

The bundled sheets are SEED sources: ``scripts/seed_option_sheets.py`` turns
each entry (with its ``<id>.json``) into an ``app.option_sheets`` entity
(``POST /v1/option-sheets``) named after ``name``. Text fields (name,
description, source, citation, licence, rates) are written here; the size
fields (as_of_date, spot, lines, expiries, strike_min, strike_max,
underlying_id) are read from the sheets (the published files, and the
synthetic sheets as the generator builds them; QuantLib needed), so the
catalogue cannot drift from the data.

Run (from ``backend/``) after regenerating any sheet::

    uv run python tools/make_example_index.py           # writes index.json
    uv run python tools/make_example_index.py --check   # fails if it differs
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any

DIR = (
    Path(__file__).resolve().parent.parent
    / "services"
    / "orchestrator"
    / "src"
    / "quantra_orchestrator"
    / "data"
    / "option_sheets"
)

SYNTHETIC_LICENSE = "synthetic (Quantra)"
SYNTHETIC_SOURCE = "Quantra synthetic sheet (quantra_orchestrator.sheets.generator); no market data"


def _flat(r: float, q: float) -> dict[str, Any]:
    return {
        "discount": {"kind": "flat", "zero_rate": r},
        "dividend_yield": q,
        "compounding": "Continuous",
        "day_counter": "Actual365Fixed",
    }


# Order = the order the portal shows them in.
EXAMPLES: tuple[dict[str, Any], ...] = (
    {
        "id": "synthetic_index_a_calm",
        "name": "Index A (SPX-like), calm",
        "kind": "synthetic",
        "description": "SPX-sized listing: dailies to 6 weeks, Fridays to 6 months, monthlies "
        "to 2 years, quarterlies and Decembers to 5 years. Heston prices (calm regime), "
        "0.1 vol pt noise, spreads / zero bids / volumes drawn from hand-set parameters.",
        "source": SYNTHETIC_SOURCE,
        "license": SYNTHETIC_LICENSE,
        "rates": _flat(0.04, 0.013),
    },
    {
        "id": "synthetic_index_a_stressed",
        "name": "Index A (SPX-like), stressed",
        "kind": "synthetic",
        "description": "Same listing as Index A calm in a sell-off: Bates prices (Heston + "
        "jumps, high current variance, steep skew), spreads twice as wide.",
        "source": SYNTHETIC_SOURCE,
        "license": SYNTHETIC_LICENSE,
        "rates": _flat(0.04, 0.013),
    },
    {
        "id": "synthetic_index_b",
        "name": "Index B (NDX-like)",
        "kind": "synthetic",
        "description": "NDX-sized listing: dailies 1 week, Fridays 3 months, monthlies 2 "
        "years, quarterlies 3 years, Decembers 4 years. Heston (higher vol level), wide "
        "NDX-like spreads (allow max relative spread 0.15 in the forward filter).",
        "source": SYNTHETIC_SOURCE,
        "license": SYNTHETIC_LICENSE,
        "rates": _flat(0.04, 0.007),
        # NDX-like spreads: the engine's default 5 % relative-spread filter drops every
        # parity pair, so the forwards fail without this (portal prefills it).
        "filter": {"max_relative_spread": 0.15},
    },
    {
        "id": "synthetic_index_c",
        "name": "Index C (RUT-like)",
        "kind": "synthetic",
        "description": "RUT-sized listing: Fridays to 3 months, monthlies 2 years, quarterlies "
        "3 years. Heston (small-cap regime: high vol, less negative correlation).",
        "source": SYNTHETIC_SOURCE,
        "license": SYNTHETIC_LICENSE,
        "rates": _flat(0.04, 0.015),
    },
    {
        "id": "synthetic_broken",
        "name": "Index A with defects",
        "kind": "synthetic",
        "description": "Index A calm with injected defects: 20 crossed sides (bid > ask), the "
        "expiry nearest 6 months re-quoted at 0.7 x vol (calendar arbitrage), 6 near-the-"
        "money lines of the third expiry priced off a stale spot 2 % lower.",
        "source": SYNTHETIC_SOURCE,
        "license": SYNTHETIC_LICENSE,
        "rates": _flat(0.04, 0.013),
    },
    {
        "id": "andreasen_huge_2010",
        "name": "Andreasen-Huge 2010 (published)",
        "kind": "published",
        "description": "The SPX example of the Andreasen-Huge volatility interpolation paper: "
        "spot 2772.7 on 2010-03-01, 12 maturities, 155 mid vols. Prices are Black-76 at "
        "r = q = 0 on the paper's vols; the bid/ask spread (1 %) is synthetic.",
        "source": "Andreasen J., Huge B. (2010), Volatility Interpolation, as tabulated in "
        "QuantLib test-suite/andreasenhugevolatilityinterpl.cpp; prices and spread: Quantra",
        "citation": "https://ssrn.com/abstract=1694972",
        "license": "published table (Andreasen & Huge 2010; QuantLib test suite, BSD-3)",
        "rates": {
            "discount": {"kind": "flat", "zero_rate": 0.0},
            "dividend_yield": 0.0,
            "compounding": "Continuous",
            "day_counter": "Actual365Fixed",
        },
    },
    {
        "id": "dax_sepp_2002",
        "name": "DAX 2002, Sepp (published)",
        "kind": "published",
        "description": "The DAX data of Sepp's jump-diffusion / stochastic-volatility paper, "
        "the classic Heston calibration set of QuantLib's test suite: spot 4468.17, 13 "
        "strikes x 8 maturities (13 to 703 days), 104 mid vols, a zero rate per maturity. "
        "As-of 2002-11-05 is chosen for the example; prices are Black-Scholes on the "
        "paper's vols and rates; the bid/ask spread (1 %) is synthetic.",
        "source": "Sepp A., Pricing European-Style Options under Jump Diffusion Processes with "
        "Stochastic Volatility: Applications of Fourier Transform, as tabulated in QuantLib "
        "test-suite/hestonmodel.cpp; as-of date, prices and spread: Quantra",
        "citation": "http://math.ut.ee/~spartak/papers/stochjumpvols.pdf",
        "license": "published table (Sepp; QuantLib test suite, BSD-3)",
        "rates": None,  # filled from the sheet's zero curve
    },
)


def _document(directory: Path, sheet_id: str) -> dict[str, Any]:
    path = directory / f"{sheet_id}.json"
    if path.exists():
        doc: dict[str, Any] = json.loads(path.read_text())
        return doc
    # Synthetic catalogue entries are generated, never stored.
    from quantra_orchestrator.sheets import generator  # noqa: PLC0415

    sheet: dict[str, Any] = json.loads(generator.catalogue_sheet(sheet_id)[0])
    return sheet


def build(directory: Path) -> dict[str, Any]:
    out = []
    for ex in EXAMPLES:
        doc = _document(directory, str(ex["id"]))
        quotes = doc["sheet"]["quotes"]
        strikes = [float(q["strike"]) for q in quotes]
        item = {
            "id": ex["id"],
            "name": ex["name"],
            "kind": ex["kind"],
            "description": ex["description"],
            "source": ex["source"],
            "citation": ex.get("citation"),
            "license": ex["license"],
            "as_of_date": doc["as_of_date"],
            "spot": doc["spot"]["value"],
            "lines": len(quotes),
            "expiries": len({q["expiry"] for q in quotes}),
            "strike_min": min(strikes),
            "strike_max": max(strikes),
            "underlying_id": doc["sheet"]["underlying_id"],
            "rates": ex["rates"],
            "filter": ex.get("filter"),
        }
        if item["rates"] is None:
            src = doc["_source"]["rates"]
            item["rates"] = {
                "discount": {
                    "kind": "zero_curve",
                    "nodes": [
                        {"date": n["date"], "zero_rate": n["zero_rate"]} for n in src["nodes"]
                    ],
                    "interpolation": "Linear",
                },
                "dividend_yield": src["dividend_yield"],
                "compounding": "Continuous",
                "day_counter": "Actual365Fixed",
            }
        out.append(item)
    return {
        "_note": "Catalogue of the example option sheets (synthetic or published; no vendor "
        "data). Generated by backend/tools/make_example_index.py. `rates` = the curves the "
        "prices were computed on (informational); `filter` = the quote filter the sheet needs "
        "beyond the engine defaults (null: none).",
        "examples": out,
    }


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    ap.add_argument("--check", action="store_true")
    ap.add_argument("--dir", type=Path, default=DIR)
    args = ap.parse_args()
    text = json.dumps(build(args.dir), indent=2) + "\n"
    path = args.dir / "index.json"
    if args.check:
        if not path.exists() or path.read_text() != text:
            sys.exit(f"{path} is stale: rerun tools/make_example_index.py")
        print(f"{path}: up to date")
        return
    path.write_text(text)
    print(f"wrote {path} ({len(EXAMPLES)} examples)")


if __name__ == "__main__":
    main()
