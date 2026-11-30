#!/usr/bin/env python3
"""Regenerate the Andreasen-Huge (2010) published-data option sheet fixture.

Source of the numbers (copied verbatim below, ``RAW`` / ``MATURITY_TIMES`` /
``SPOT``): QuantLib's test suite, ``test-suite/andreasenhugevolatilityinterpl.cpp``,
function ``AndreasenHugeExampleData()``,

    // This is the example market data from the original paper
    // Andreasen J., Huge B., 2010. Volatility Interpolation
    // https://ssrn.com/abstract=1694972

    Copyright (C) 2017, 2018 Klaus Spanderen. Part of QuantLib, distributed
    under the QuantLib license (modified BSD, https://www.quantlib.org/license.shtml).

The table: spot 2772.7, today 1 March 2010, flat r = q = 0, Actual365Fixed,
12 maturities (years), 29 moneyness rows x 12 MID implied vols (0.0 = no quote).

What this script ADDS (ours, not the paper's) and states in the fixture
``_note`` and in ``quantra_orchestrator/data/option_sheets/README.md``:

* expiry dates: ``as_of + round(T * 365)`` calendar days (Actual365Fixed);
  QuantLib's test truncates (``Size(365 * T)``), which lands one day earlier
  on 8 of the 12 maturities;
* strikes: ``moneyness * 2772.7`` rounded to 2 dp;
* prices: undiscounted Black-76 with r = q = 0 (forward = spot), the year
  fraction of the rounded expiry date, the paper's mid vol, for BOTH the call
  and the put at every quoted point;
* bid / ask: ``mid -/+ h`` with the single synthetic half-spread
  ``h = max(1 % * mid, 0.05)`` index points (relative 1 % of the price,
  absolute floor 0.05 points). A bid that would fall to or below 0 is set to 0.

Run (from ``backend/``)::

    uv run python tools/make_ah_sheet.py            # writes the fixture
    uv run python tools/make_ah_sheet.py --check    # fails if it differs
    uv run python tools/make_ah_sheet.py --cpp path/to/andreasenhugevolatilityinterpl.cpp
        # also asserts the embedded table equals the one in a QuantLib checkout
"""

from __future__ import annotations

import argparse
import json
import math
import re
import sys
from datetime import date, timedelta
from pathlib import Path
from typing import Any

SPOT = 2772.7
AS_OF = date(2010, 3, 1)
HALF_SPREAD_REL = 0.01
HALF_SPREAD_FLOOR = 0.05

FIXTURE = (
    Path(__file__).resolve().parent.parent
    / "services"
    / "orchestrator"
    / "src"
    / "quantra_orchestrator"
    / "data"
    / "option_sheets"
    / "andreasen_huge_2010.json"
)

# QuantLib test-suite/andreasenhugevolatilityinterpl.cpp, AndreasenHugeExampleData().
# Kept in the source layout (verbatim rows) so it diffs against the C++ table.
# fmt: off
MATURITY_TIMES: tuple[float, ...] = (
    0.025, 0.101, 0.197, 0.274, 0.523, 0.772,
    1.769, 2.267, 2.784, 3.781, 4.778, 5.774,
)

# Row = (moneyness, 12 mid vols); 0.0 = no quote.
RAW: tuple[tuple[float, ...], ...] = (
    (0.5131, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000, 0.3366, 0.3291, 0.0000, 0.0000),  # noqa: E501
    (0.5864, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000, 0.3178, 0.3129, 0.3008, 0.0000),  # noqa: E501
    (0.6597, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000, 0.3019, 0.2976, 0.2975, 0.0000),  # noqa: E501
    (0.7330, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000, 0.2863, 0.2848, 0.2848, 0.0000),  # noqa: E501
    (0.7697, 0.0000, 0.0000, 0.0000, 0.3262, 0.3079, 0.3001, 0.2843, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000),  # noqa: E501
    (0.8063, 0.0000, 0.0000, 0.0000, 0.3058, 0.2936, 0.2876, 0.2753, 0.2713, 0.2711, 0.2711, 0.2722, 0.2809),  # noqa: E501
    (0.8430, 0.0000, 0.0000, 0.0000, 0.2887, 0.2798, 0.2750, 0.2666, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000),  # noqa: E501
    (0.8613, 0.3365, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000),  # noqa: E501
    (0.8796, 0.3216, 0.2906, 0.2764, 0.2717, 0.2663, 0.2637, 0.2575, 0.2555, 0.2580, 0.2585, 0.2611, 0.2693),  # noqa: E501
    (0.8979, 0.3043, 0.2797, 0.2672, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000),  # noqa: E501
    (0.9163, 0.2880, 0.2690, 0.2578, 0.2557, 0.2531, 0.2519, 0.2497, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000),  # noqa: E501
    (0.9346, 0.2724, 0.2590, 0.2489, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000),  # noqa: E501
    (0.9529, 0.2586, 0.2488, 0.2405, 0.2407, 0.2404, 0.2411, 0.2418, 0.2410, 0.2448, 0.2469, 0.2501, 0.2584),  # noqa: E501
    (0.9712, 0.2466, 0.2390, 0.2329, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000),  # noqa: E501
    (0.9896, 0.2358, 0.2300, 0.2253, 0.2269, 0.2284, 0.2299, 0.2347, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000),  # noqa: E501
    (1.0079, 0.2247, 0.2213, 0.2184, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000),  # noqa: E501
    (1.0262, 0.2159, 0.2140, 0.2123, 0.2142, 0.2173, 0.2198, 0.2283, 0.2275, 0.2322, 0.2384, 0.2392, 0.2486),  # noqa: E501
    (1.0445, 0.2091, 0.2076, 0.2069, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000),  # noqa: E501
    (1.0629, 0.2056, 0.2024, 0.2025, 0.2039, 0.2074, 0.2104, 0.2213, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000),  # noqa: E501
    (1.0812, 0.2045, 0.1982, 0.1984, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000),  # noqa: E501
    (1.0995, 0.2025, 0.1959, 0.1944, 0.1962, 0.1988, 0.2022, 0.2151, 0.2161, 0.2219, 0.2269, 0.2305, 0.2399),  # noqa: E501
    (1.1178, 0.1933, 0.1929, 0.1920, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000),  # noqa: E501
    (1.1362, 0.0000, 0.0000, 0.0000, 0.1902, 0.1914, 0.1950, 0.2091, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000),  # noqa: E501
    (1.1728, 0.0000, 0.0000, 0.0000, 0.1885, 0.1854, 0.1888, 0.2039, 0.2058, 0.2122, 0.2186, 0.2223, 0.2321),  # noqa: E501
    (1.2095, 0.0000, 0.0000, 0.0000, 0.1867, 0.1811, 0.1839, 0.1990, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000),  # noqa: E501
    (1.2461, 0.0000, 0.0000, 0.0000, 0.1871, 0.1785, 0.1793, 0.1945, 0.0000, 0.2054, 0.2103, 0.2164, 0.2251),  # noqa: E501
    (1.3194, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000, 0.1988, 0.2054, 0.2105, 0.2190),  # noqa: E501
    (1.3927, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000, 0.1930, 0.2002, 0.2054, 0.2135),  # noqa: E501
    (1.4660, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000, 0.0000, 0.1849, 0.1964, 0.2012, 0.0000),  # noqa: E501
)
# fmt: on

NOTE = (
    "Published option data, NOT a licensed vendor sheet. Mid implied vols, moneyness grid, "
    "maturities and spot 2772.7 on 2010-03-01 are the example market data of "
    "Andreasen J., Huge B. (2010), Volatility Interpolation, "
    "https://ssrn.com/abstract=1694972, as tabulated in QuantLib's test suite "
    "(test-suite/andreasenhugevolatilityinterpl.cpp, AndreasenHugeExampleData(), "
    "QuantLib BSD licence). The paper gives MID VOLS ONLY. Ours: expiry = as_of + "
    "round(T*365) days (Actual365Fixed; QuantLib's test truncates); strike = "
    "moneyness*2772.7 rounded to 2 dp; prices = undiscounted Black-76 with r = q = 0 "
    "(forward = spot) for both call and put at every quoted point; bid/ask = "
    "mid -/+ h with the SYNTHETIC half-spread h = max(1% * mid, 0.05 index points), "
    "bid floored at 0. Regenerate with backend/tools/make_ah_sheet.py."
)


def _norm_cdf(x: float) -> float:
    return 0.5 * math.erfc(-x / math.sqrt(2.0))


def black76(*, call: bool, forward: float, strike: float, vol: float, t: float) -> float:
    """Undiscounted Black-76 price (r = 0)."""

    sd = vol * math.sqrt(t)
    d1 = math.log(forward / strike) / sd + 0.5 * sd
    d2 = d1 - sd
    if call:
        return forward * _norm_cdf(d1) - strike * _norm_cdf(d2)
    return strike * _norm_cdf(-d2) - forward * _norm_cdf(-d1)


def expiry_days(t: float) -> int:
    return math.floor(t * 365.0 + 0.5)


def bid_ask(mid: float) -> tuple[float, float]:
    h = max(HALF_SPREAD_REL * mid, HALF_SPREAD_FLOOR)
    return max(mid - h, 0.0), mid + h


def build() -> dict[str, Any]:
    quotes: list[dict[str, Any]] = []
    expiries = [(t, AS_OF + timedelta(days=expiry_days(t))) for t in MATURITY_TIMES]
    # Engine sheets are ordered by expiry, then strike.
    for j, (_t, expiry) in enumerate(expiries):
        tau = (expiry - AS_OF).days / 365.0
        for row in RAW:
            vol = row[j + 1]
            if vol <= 0.0:
                continue
            strike = round(row[0] * SPOT, 2)
            line: dict[str, Any] = {"expiry": expiry.isoformat(), "strike": strike}
            for side, is_call in (("call", True), ("put", False)):
                mid = black76(call=is_call, forward=SPOT, strike=strike, vol=vol, t=tau)
                bid, ask = bid_ask(mid)
                line[f"{side}_bid"] = bid
                line[f"{side}_ask"] = ask
            quotes.append(line)
    return {
        "_note": NOTE,
        "_source": {
            "paper": "Andreasen J., Huge B., 2010. Volatility Interpolation. "
            "https://ssrn.com/abstract=1694972",
            "table": "QuantLib test-suite/andreasenhugevolatilityinterpl.cpp "
            "AndreasenHugeExampleData() (Copyright (C) 2017, 2018 Klaus Spanderen; "
            "QuantLib license, modified BSD)",
            "rates": "flat r = q = 0, Actual365Fixed (as in the QuantLib test)",
            "expiries": [
                {"T": t, "days": (e - AS_OF).days, "expiry": e.isoformat()} for t, e in expiries
            ],
            "half_spread": {"relative": HALF_SPREAD_REL, "floor_points": HALF_SPREAD_FLOOR},
            "generator": "backend/tools/make_ah_sheet.py",
        },
        "as_of_date": AS_OF.isoformat(),
        "spot": {"id": "AH2010_SPOT", "kind": "Price", "value": SPOT, "quote_type": "Curve"},
        "sheet": {
            "id": "AH2010_PUBLISHED",
            "underlying_id": "AH2010",
            "option_style": "European",
            "quotes": quotes,
        },
    }


def check_against_cpp(path: Path) -> None:
    """Assert the embedded table equals the one in a QuantLib test-suite file."""

    text = path.read_text()
    body = text[text.index("AndreasenHugeExampleData()") :]
    mats = re.search(r"maturityTimes\[\]\s*=\s*\{([^}]*)\}", body)
    raw = re.search(r"raw\[\]\[13\]\s*=\s*\{(.*?)\};", body, re.S)
    if mats is None or raw is None:
        sys.exit(f"{path}: table not found")
    got_mats = tuple(float(x) for x in mats.group(1).split(","))
    got_raw = tuple(
        tuple(float(x) for x in row.split(",")) for row in re.findall(r"\{([^{}]*)\}", raw.group(1))
    )
    if got_mats != MATURITY_TIMES or got_raw != RAW:
        sys.exit(f"{path}: table differs from the embedded copy")
    print(f"{path}: table identical ({len(got_raw)} rows x {len(got_mats)} maturities)")


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    ap.add_argument("--check", action="store_true", help="fail if the fixture differs")
    ap.add_argument("--cpp", type=Path, help="QuantLib andreasenhugevolatilityinterpl.cpp")
    ap.add_argument("--out", type=Path, default=FIXTURE)
    args = ap.parse_args()
    if args.cpp is not None:
        check_against_cpp(args.cpp)
    text = json.dumps(build(), indent=2) + "\n"
    if args.check:
        # Run as a script: this directory is on sys.path (tests import the module by path).
        from _json_compare import first_difference  # noqa: PLC0415

        diff = first_difference(json.loads(args.out.read_text()), json.loads(text))
        if diff is not None:
            sys.exit(
                f"{args.out} is stale: rerun tools/make_ah_sheet.py (first difference: {diff})"
            )
        print(f"{args.out}: up to date")
        return
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(text)
    n = len(build()["sheet"]["quotes"])
    print(f"wrote {args.out} ({n} quote lines)")


if __name__ == "__main__":
    main()
