#!/usr/bin/env python3
"""Regenerate the Sepp (2002) DAX published-data option sheet.

Source of the numbers (copied verbatim below, ``DAYS`` / ``ZERO_RATES`` /
``STRIKES`` / ``VOLS`` / ``SPOT``): QuantLib's test suite,
``test-suite/hestonmodel.cpp``, function ``getDAXCalibrationMarketData()``,

    /* this example is taken from A. Sepp
       Pricing European-Style Options under Jump Diffusion Processes
       with Stochstic Volatility: Applications of Fourier Transform
       http://math.ut.ee/~spartak/papers/stochjumpvols.pdf
    */

    Part of QuantLib, distributed under the QuantLib license (modified BSD,
    https://www.quantlib.org/license.shtml).

The table: DAX spot 4468.17, 8 maturities in calendar days (13 … 703) with a
zero rate per maturity (QuantLib builds a ``ZeroCurve`` on them, Actual365Fixed,
continuous), dividend yield 0, 13 strikes (3400 … 5600) x 8 MID implied vols
(104 points, all quoted).

What this script ADDS (ours, not the paper's) and states in the sheet
``_note`` and in ``data/option_sheets/README.md``:

* as-of date 2002-11-05: QuantLib uses its evaluation date, the paper's DAX
  data is from 2002; the date is chosen for the example;
* expiry dates: ``as_of + t`` calendar days (QuantLib's helpers round the
  maturities to whole weeks; we keep the days);
* prices: Black-Scholes with the maturity's zero rate (continuous,
  Actual365Fixed; the expiry falls on the curve node, so the discount factor
  is ``exp(-r t / 365)``), dividend 0, the mid vol, for BOTH the call and the
  put at every point;
* bid / ask: ``mid -/+ h`` with the single synthetic half-spread
  ``h = max(1 % * mid, 0.05)`` index points (as the Andreasen-Huge sheet). A
  bid that would fall to or below 0 is set to 0.

Run (from ``backend/``)::

    uv run python tools/make_dax_sheet.py            # writes the sheet
    uv run python tools/make_dax_sheet.py --check    # fails if it differs
    uv run python tools/make_dax_sheet.py --cpp path/to/hestonmodel.cpp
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

OUT = (
    Path(__file__).resolve().parent.parent
    / "services"
    / "orchestrator"
    / "src"
    / "quantra_orchestrator"
    / "data"
    / "option_sheets"
    / "dax_sepp_2002.json"
)

SPOT = 4468.17
AS_OF = date(2002, 11, 5)  # chosen for the example (QuantLib: the evaluation date)
HALF_SPREAD_REL = 0.01
HALF_SPREAD_FLOOR = 0.05

# QuantLib test-suite/hestonmodel.cpp, getDAXCalibrationMarketData(), verbatim.
# fmt: off
DAYS: tuple[int, ...] = (13, 41, 75, 165, 256, 345, 524, 703)
ZERO_RATES: tuple[float, ...] = (0.0357, 0.0349, 0.0341, 0.0355, 0.0359, 0.0368, 0.0386, 0.0401)
STRIKES: tuple[float, ...] = (
    3400, 3600, 3800, 4000, 4200, 4400, 4500, 4600, 4800, 5000, 5200, 5400, 5600,
)
# Row = strike, column = maturity (v[s*8+m]).
VOLS: tuple[float, ...] = (
    0.6625, 0.4875, 0.4204, 0.3667, 0.3431, 0.3267, 0.3121, 0.3121,
    0.6007, 0.4543, 0.3967, 0.3511, 0.3279, 0.3154, 0.2984, 0.2921,
    0.5084, 0.4221, 0.3718, 0.3327, 0.3155, 0.3027, 0.2919, 0.2889,
    0.4541, 0.3869, 0.3492, 0.3149, 0.2963, 0.2926, 0.2819, 0.2800,
    0.4060, 0.3607, 0.3330, 0.2999, 0.2887, 0.2811, 0.2751, 0.2775,
    0.3726, 0.3396, 0.3108, 0.2781, 0.2788, 0.2722, 0.2661, 0.2686,
    0.3550, 0.3277, 0.3012, 0.2781, 0.2781, 0.2661, 0.2661, 0.2681,
    0.3428, 0.3209, 0.2958, 0.2740, 0.2688, 0.2627, 0.2580, 0.2620,
    0.3302, 0.3062, 0.2799, 0.2631, 0.2573, 0.2533, 0.2504, 0.2544,
    0.3343, 0.2959, 0.2705, 0.2540, 0.2504, 0.2464, 0.2448, 0.2462,
    0.3460, 0.2845, 0.2624, 0.2463, 0.2425, 0.2385, 0.2373, 0.2422,
    0.3857, 0.2860, 0.2578, 0.2399, 0.2357, 0.2327, 0.2312, 0.2351,
    0.3976, 0.2860, 0.2607, 0.2356, 0.2297, 0.2268, 0.2241, 0.2320,
)
# fmt: on

CITATION = (
    "Sepp A., Pricing European-Style Options under Jump Diffusion Processes "
    "with Stochastic Volatility: Applications of Fourier Transform, "
    "http://math.ut.ee/~spartak/papers/stochjumpvols.pdf"
)
NOTE = (
    "Published option data, NOT a vendor sheet. DAX spot 4468.17, maturities (13 to 703 "
    "days), zero rates per maturity, strikes 3400 to 5600 and the 104 mid implied vols "
    f"are the example market data of {CITATION}, as tabulated in QuantLib's test suite "
    "(test-suite/hestonmodel.cpp, getDAXCalibrationMarketData(), QuantLib BSD licence). "
    "The paper gives MID VOLS ONLY. Ours: as-of 2002-11-05 (chosen for the example; "
    "QuantLib uses its evaluation date); expiry = as_of + t calendar days; prices = "
    "Black-Scholes with the maturity's zero rate (continuous, Actual365Fixed) and "
    "dividend 0 for both call and put at every point; bid/ask = mid -/+ h with the "
    "SYNTHETIC half-spread h = max(1% * mid, 0.05 index points), bid floored at 0. "
    "Regenerate with backend/tools/make_dax_sheet.py."
)


def _norm_cdf(x: float) -> float:
    return 0.5 * math.erfc(-x / math.sqrt(2.0))


def black_scholes(
    *, call: bool, spot: float, strike: float, vol: float, t: float, r: float
) -> float:
    """Discounted Black-Scholes price, continuous rate ``r``, no dividend."""

    df = math.exp(-r * t)
    fwd = spot / df
    sd = vol * math.sqrt(t)
    d1 = math.log(fwd / strike) / sd + 0.5 * sd
    d2 = d1 - sd
    if call:
        return df * (fwd * _norm_cdf(d1) - strike * _norm_cdf(d2))
    return df * (strike * _norm_cdf(-d2) - fwd * _norm_cdf(-d1))


def bid_ask(mid: float) -> tuple[float, float]:
    h = max(HALF_SPREAD_REL * mid, HALF_SPREAD_FLOOR)
    return max(mid - h, 0.0), mid + h


def zero_curve() -> list[dict[str, Any]]:
    """The QuantLib test's curve nodes: settlement at the first rate, then one per maturity."""

    nodes = [{"date": AS_OF.isoformat(), "days": 0, "zero_rate": ZERO_RATES[0]}]
    nodes += [
        {"date": (AS_OF + timedelta(days=d)).isoformat(), "days": d, "zero_rate": r}
        for d, r in zip(DAYS, ZERO_RATES, strict=True)
    ]
    return nodes


def build() -> dict[str, Any]:
    quotes: list[dict[str, Any]] = []
    for m, (days, r) in enumerate(zip(DAYS, ZERO_RATES, strict=True)):
        expiry = AS_OF + timedelta(days=days)
        t = days / 365.0
        for s, strike in enumerate(STRIKES):
            vol = VOLS[s * len(DAYS) + m]
            line: dict[str, Any] = {"expiry": expiry.isoformat(), "strike": float(strike)}
            for side, is_call in (("call", True), ("put", False)):
                mid = black_scholes(call=is_call, spot=SPOT, strike=strike, vol=vol, t=t, r=r)
                bid, ask = bid_ask(mid)
                line[f"{side}_bid"] = bid
                line[f"{side}_ask"] = ask
            quotes.append(line)
    return {
        "_note": NOTE,
        "_source": {
            "paper": CITATION,
            "table": "QuantLib test-suite/hestonmodel.cpp getDAXCalibrationMarketData() "
            "(QuantLib license, modified BSD)",
            "rates": {
                "discount": "zero curve, linear in zero rates, continuous, Actual365Fixed "
                "(as QuantLib's ZeroCurve in the test)",
                "nodes": zero_curve(),
                "dividend_yield": 0.0,
            },
            "as_of": "2002-11-05 chosen for the example (the paper's DAX data is from 2002)",
            "half_spread": {"relative": HALF_SPREAD_REL, "floor_points": HALF_SPREAD_FLOOR},
            "generator": "backend/tools/make_dax_sheet.py",
        },
        "as_of_date": AS_OF.isoformat(),
        "spot": {"id": "DAX2002_SPOT", "kind": "Price", "value": SPOT, "quote_type": "Curve"},
        "sheet": {
            "id": "DAX2002_PUBLISHED",
            "underlying_id": "DAX2002",
            "option_style": "European",
            "quotes": quotes,
        },
    }


def _floats(text: str) -> tuple[float, ...]:
    return tuple(float(x) for x in text.replace("\n", " ").split(",") if x.strip())


def check_against_cpp(path: Path) -> None:
    """Assert the embedded table equals the one in a QuantLib test-suite file."""

    text = path.read_text()
    body = text[text.index("getDAXCalibrationMarketData()") :]
    found = {
        k: re.search(pat, body, re.S)
        for k, pat in {
            "t": r"Integer t\[\]\s*=\s*\{([^}]*)\}",
            "r": r"Rate r\[\]\s*=\s*\{([^}]*)\}",
            "v": r"Volatility v\[\]\s*=\s*\{([^}]*)\}",
            "k": r"Real strike\[\]\s*=\s*\{([^}]*)\}",
            "s0": r"SimpleQuote>\(([0-9.]+)\)",
        }.items()
    }
    if any(m is None for m in found.values()):
        sys.exit(f"{path}: table not found")
    got = {k: m.group(1) for k, m in found.items() if m is not None}
    ok = (
        tuple(int(x) for x in _floats(got["t"])) == DAYS
        and _floats(got["r"]) == ZERO_RATES
        and _floats(got["v"]) == VOLS
        and _floats(got["k"]) == STRIKES
        and float(got["s0"]) == SPOT
    )
    if not ok:
        sys.exit(f"{path}: table differs from the embedded copy")
    print(f"{path}: table identical ({len(STRIKES)} strikes x {len(DAYS)} maturities)")


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    ap.add_argument("--check", action="store_true", help="fail if the sheet differs")
    ap.add_argument("--cpp", type=Path, help="QuantLib test-suite/hestonmodel.cpp")
    ap.add_argument("--out", type=Path, default=OUT)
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
                f"{args.out} is stale: rerun tools/make_dax_sheet.py (first difference: {diff})"
            )
        print(f"{args.out}: up to date")
        return
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(text)
    print(f"wrote {args.out} ({len(build()['sheet']['quotes'])} quote lines)")


if __name__ == "__main__":
    main()
