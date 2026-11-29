"""Self-hosted boot smoke — price REAL market data through the orchestrator.

Run this after ``docker compose up -d`` (repo root) has settled. It is the
capstone liveness gate for the self-hosted stack: it proves the whole chain —
orchestrator → MD service → gRPC engine — actually prices off the REAL public
market data the stack ingests at boot, and that the returned NPV is
*input-sensitive* (moves when the swap's fixed rate moves). The
input-sensitivity check guards against a stub / short-circuiting orchestrator
that returns a constant regardless of the request.

What it does:

1. Waits for the orchestrator's ``/health``.
2. Fetches ``GET /v1/curves`` and picks the seeded data-backed curves:
   **"USD Treasury (public, daily)"** (US Treasury par-yield strip) and, when
   the Bank of England feeds are on (``QUANTRA_BOE_DATA=1``), **"GBP SONIA
   OIS (BoE, daily public)"** (Bank of England SONIA OIS strip). Both
   reference quote ids resolved server-side by the market-data service.
3. GBP (when seeded): prices a spot-starting 5Y SONIA OIS payer swap on the GBP curve at a
   low (2%) and a high (6%) fixed rate, asserts the payer NPV falls as the
   rate rises, and that the swap's fair rate reprices the 5Y input quote to
   within 0.1 bp (the curve is bootstrapped on the same conventions).
4. USD: prices a 5Y semiannual Treasury note on the Treasury curve with a 2%
   and a 6% coupon (clean price must rise with the coupon) and with a coupon
   equal to the 5Y par yield (clean price must be par within 5 cents).

Every price is taken at the curve's own ``reference_date`` and must echo a
non-empty ``resolved_quotes`` list.

Fresh-boot behaviour: the curves are seeded before the public-feed boot
ingests necessarily finish, so quote resolution can 422 for a short while.
The smoke retries briefly; if no market data ever resolves (e.g. an
air-gapped host where the public feeds are unreachable) it exits with the
DISTINCT exit code 3 and a clear "no market data ingested yet" message —
that state is not an install/upgrade failure, and the daily ingest cron
will keep retrying.

Exit codes: 0 = passed; 3 = app healthy but no market data ingested yet;
anything else = a real failure (diagnostic on stderr).

Deliberately stdlib-only (no httpx) so it also runs with a bare ``python3``
next to the deploy scripts (``deploy/upgrade.sh`` invokes it when present).

Usage::

    # from backend/, against the default stack (host :8080)
    uv run python scripts/self_hosted_smoke.py

    # against an isolated project's orchestrator (e.g. a proof stack on :8085)
    QUANTRA_ORCH_URL=http://localhost:8085 python3 scripts/self_hosted_smoke.py
"""

from __future__ import annotations

import datetime as dt
import json
import math
import os
import sys
import time
import urllib.error
import urllib.request
from typing import Any

ORCH_URL = os.environ.get("QUANTRA_ORCH_URL", "http://localhost:8080").rstrip("/")

# The two curves scripts/seed_reference_entities.py seeds; every pillar carries a
# quote_id into the public-feed strips (BoE SONIA OIS / US Treasury).
_GBP_CURVE = "GBP SONIA OIS (BoE, daily public)"
_USD_CURVE = "USD Treasury (public, daily)"
_CURVE_NAMES = (_GBP_CURVE, _USD_CURVE)
# The GBP curve is seeded only with the Bank of England feeds on
# (QUANTRA_BOE_DATA=1, same seed step as the USD curve); without it the smoke
# checks the USD curve alone.
_REQUIRED_CURVES = (_USD_CURVE,)

# Keys of a /v1/curves item that the price endpoints' CurveRef accepts. The
# read model also carries response-only fields (created_at / updated_at /
# ...) that the strict request model rejects, so whitelist.
_CURVE_REF_KEYS = (
    "name",
    "currency",
    "day_counter",
    "reference_date",
    "points",
)
_CURVE_BODY_KEYS = ("interpolator", "bootstrap_trait")

_HTTP_OK = 200
_HTTP_UNPROCESSABLE = 422

_RATE_LO = 0.02
_RATE_HI = 0.06

# A 5Y payer swap on 1MM notional has roughly 4.5 rate-DV, so a 4% fixed-rate
# swing moves NPV by ~180k; require far less (well above numerical noise).
_MIN_NPV_DELTA = 1_000.0
# A par swap built on the curve's own conventions reprices its input quote.
_PAR_TOLERANCE = 1e-5  # 0.1 bp
# A note paying the par yield is worth par; the curve's notes settle one
# business day later than cash Treasuries, worth a few tenths of a cent.
_PAR_PRICE_TOLERANCE = 0.05
# A 4% coupon difference on a 5Y note moves the price by ~18 points.
_MIN_PRICE_DELTA = 5.0

_GBP_5Y_QUOTE = "GBP.RATES.BOE.OIS.5Y.PAR"
_USD_5Y_QUOTE = "USD.RATES.UST.OFFICIAL.5Y.YIELD"

# How long to keep retrying while the boot ingests land quotes.
_MD_RETRY_SECONDS = 240.0
# The DISTINCT exit code for "app healthy, but no market data ingested yet".
EXIT_NO_MARKET_DATA = 3


class _NoMarketData(Exception):
    """Quote resolution failed because no ingested quotes cover the curve."""


def _request(
    method: str, path: str, payload: dict[str, Any] | None = None, timeout: float = 45.0
) -> tuple[int, dict[str, Any]]:
    """One HTTP round-trip; returns (status, parsed-json-or-{})."""

    body = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(  # noqa: S310 - fixed http(s) orchestrator URL
        f"{ORCH_URL}{path}",
        data=body,
        method=method,
        headers={"Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:  # noqa: S310
            raw = resp.read()
            status = resp.status
    except urllib.error.HTTPError as exc:  # non-2xx still carries a JSON body
        raw = exc.read()
        status = exc.code
    try:
        parsed = json.loads(raw) if raw else {}
    except json.JSONDecodeError:
        parsed = {"_raw": raw.decode(errors="replace")[:600]}
    return status, parsed if isinstance(parsed, dict) else {"_list": parsed}


def _wait_healthy(timeout_s: float = 120.0) -> None:
    deadline = time.monotonic() + timeout_s
    last_err = "(no attempt)"
    while time.monotonic() < deadline:
        try:
            status, _ = _request("GET", "/health", timeout=5.0)
            if status == _HTTP_OK:
                return
            last_err = f"HTTP {status}"
        except OSError as exc:
            last_err = repr(exc)
        time.sleep(2.0)
    raise SystemExit(f"orchestrator at {ORCH_URL} never became healthy: {last_err}")


def _fetch_seeded_curves(timeout_s: float = 120.0) -> dict[str, dict[str, Any]]:
    """Fetch the seeded real-data curves, waiting for init-seed if needed."""

    deadline = time.monotonic() + timeout_s
    found: dict[str, dict[str, Any]] = {}
    while time.monotonic() < deadline:
        status, data = _request("GET", "/v1/curves", timeout=15.0)
        if status == _HTTP_OK:
            items = data.get("items", [])
            found = {c["name"]: c for c in items if c.get("name") in _CURVE_NAMES}
            if all(n in found for n in _REQUIRED_CURVES):
                return found
        time.sleep(5.0)
    missing = [n for n in _REQUIRED_CURVES if n not in found]
    raise SystemExit(
        f"Seeded curves never appeared on GET /v1/curves: missing {missing}. "
        "Has the init-seed one-shot container completed? "
        "Check: docker compose logs init-seed"
    )


def _curve_ref(curve: dict[str, Any], role: str) -> dict[str, Any]:
    """Project a /v1/curves item onto the inline CurveRef request shape."""

    ref = {k: curve[k] for k in _CURVE_REF_KEYS if curve.get(k) is not None}
    body = curve.get("body") or {}
    ref["body"] = {k: body[k] for k in _CURVE_BODY_KEYS if k in body}
    ref["body"]["role"] = role
    return ref


def _looks_like_unresolved_quotes(status: int, data: dict[str, Any]) -> bool:
    """A 422 whose error body points at quote/MD resolution, not the request."""

    if status != _HTTP_UNPROCESSABLE:
        return False
    blob = json.dumps(data).lower()
    return "quote" in blob and ("resolution" in blob or "resolve" in blob or "unresolved" in blob)


def _price(path: str, payload: dict[str, Any], label: str) -> dict[str, Any]:
    """POST one price request, retrying while the engine warms or quotes land."""

    deadline = time.monotonic() + _MD_RETRY_SECONDS
    last_status, last_data = -1, {}
    while True:
        last_status, last_data = _request("POST", path, payload)
        if last_status == _HTTP_OK:
            return last_data
        retryable = last_status in (502, 503, 504) or _looks_like_unresolved_quotes(
            last_status, last_data
        )
        if not retryable or time.monotonic() >= deadline:
            break
        time.sleep(10.0)
    if _looks_like_unresolved_quotes(last_status, last_data):
        raise _NoMarketData(json.dumps(last_data)[:600])
    raise SystemExit(f"[{label}] {path} failed: HTTP {last_status} — {json.dumps(last_data)[:600]}")


def _resolved(data: dict[str, Any], label: str) -> dict[str, float]:
    resolved = data.get("assembled_request", {}).get("resolved_quotes", [])
    if not resolved:
        raise SystemExit(
            f"[{label}] resolved_quotes echo is EMPTY — the market-data "
            "resolution path dropped every quote."
        )
    return {q["canonical_id"]: float(q["value"]) for q in resolved}


def _add_years(day: dt.date, years: int) -> dt.date:
    try:
        return day.replace(year=day.year + years)
    except ValueError:  # 29 February
        return day.replace(year=day.year + years, day=28)


def _sonia_index() -> dict[str, Any]:
    """The seeded SONIA index by id, else its market definition inline."""

    status, data = _request("GET", "/v1/indices?limit=200", timeout=15.0)
    if status == _HTTP_OK:
        for item in data.get("items", []):
            if item.get("name") == "SONIA":
                return {"id": item["id"]}
    return {
        "name": "SONIA",
        "kind": "Overnight",
        "currency": "GBP",
        "calendar": "UnitedKingdom",
        "day_counter": "Actual365Fixed",
        "body": {"fixing_days": 0},
    }


def _sonia_swap(as_of: str, fixed_rate: float) -> dict[str, Any]:
    effective = dt.date.fromisoformat(as_of)
    schedule = {
        "frequency": "Annual",
        "calendar": "UnitedKingdom",
        "convention": "ModifiedFollowing",
        "termination_date_convention": "ModifiedFollowing",
        "date_generation_rule": "Backward",
        "end_of_month": False,
    }
    return {
        "notional": 1_000_000.0,
        "effective_date": effective.isoformat(),
        "termination_date": _add_years(effective, 5).isoformat(),
        "fixed_rate": fixed_rate,
        "swap_type": "Payer",
        "fixed_leg": {
            "day_counter": "Actual365Fixed",
            "payment_convention": "ModifiedFollowing",
            "schedule": schedule,
        },
        "floating_leg": {
            "spread": 0.0,
            "payment_convention": "ModifiedFollowing",
            "schedule": schedule,
        },
    }


def _check_gbp(curve: dict[str, Any]) -> None:
    label = "GBP SONIA OIS"
    as_of = str(curve.get("reference_date") or "")
    if not as_of:
        raise SystemExit(f"[{label}] seeded curve has no reference_date — cannot pick an as-of")
    index = _sonia_index()
    npvs: list[float] = []
    last: dict[str, Any] = {}
    for rate in (_RATE_LO, _RATE_HI):
        payload = {
            "swap": _sonia_swap(as_of, rate),
            "curves": [_curve_ref(curve, "discount")],
            "index": index,
            "as_of": as_of,
        }
        last = _price("/v1/price/swap/ir", payload, label)
        npvs.append(float(last["result"]["npv"]))
    npv_lo, npv_hi = npvs
    if not (math.isfinite(npv_lo) and math.isfinite(npv_hi)):
        raise SystemExit(f"[{label}] non-finite NPV: lo={npv_lo} hi={npv_hi}")
    delta = npv_lo - npv_hi
    if delta < _MIN_NPV_DELTA:
        raise SystemExit(
            f"[{label}] payer NPV did not fall as the fixed rate rose "
            f"(@{_RATE_LO:.0%}={npv_lo:,.2f}, @{_RATE_HI:.0%}={npv_hi:,.2f}, "
            f"delta={delta:,.2f} < {_MIN_NPV_DELTA:,.0f}); the orchestrator may be "
            "short-circuiting / returning a constant."
        )
    quotes = _resolved(last, label)
    fair = (last["result"].get("extras") or {}).get("fair_rate")
    quote = quotes.get(_GBP_5Y_QUOTE)
    if not isinstance(fair, int | float) or quote is None:
        raise SystemExit(f"[{label}] no fair rate or no {_GBP_5Y_QUOTE} quote in the response")
    if abs(float(fair) - quote) > _PAR_TOLERANCE:
        raise SystemExit(
            f"[{label}] the 5Y par swap does not reprice its input quote: fair "
            f"{float(fair):.6%} vs quote {quote:.6%}"
        )
    print(
        f"  [{label}] OK @ as_of {as_of} — 5Y OIS NPV @{_RATE_LO:.0%}={npv_lo:,.2f}, "
        f"@{_RATE_HI:.0%}={npv_hi:,.2f}; fair {float(fair):.5%} = 5Y quote {quote:.5%} "
        f"({(float(fair) - quote) * 1e4:+.4f} bp); {len(quotes)} quotes resolved"
    )


def _treasury_note(as_of: str, coupon: float) -> dict[str, Any]:
    issue = dt.date.fromisoformat(as_of)
    return {
        "face_amount": 100.0,
        "coupon_rate": coupon,
        "settlement_days": 1,
        "redemption": 100.0,
        "frequency": "Semiannual",
        "calendar": "UnitedStatesGovernmentBond",
        "convention": "Unadjusted",
        "termination_date_convention": "Unadjusted",
        "date_generation_rule": "Backward",
        "end_of_month": False,
        "accrual_day_counter": "ActualActualBond",
        "payment_convention": "Following",
        "issue_date": issue.isoformat(),
        "effective_date": issue.isoformat(),
        "termination_date": _add_years(issue, 5).isoformat(),
        "yield": {
            "day_counter": "ActualActualBond",
            "compounding": "Compounded",
            "frequency": "Semiannual",
        },
    }


def _check_usd(curve: dict[str, Any]) -> None:
    label = "USD Treasury"
    as_of = str(curve.get("reference_date") or "")
    if not as_of:
        raise SystemExit(f"[{label}] seeded curve has no reference_date — cannot pick an as-of")

    def clean(coupon: float) -> tuple[float, dict[str, Any]]:
        payload = {
            "bond": _treasury_note(as_of, coupon),
            "curves": [_curve_ref(curve, "discount")],
            "as_of": as_of,
        }
        data = _price("/v1/price/bonds/fixed", payload, label)
        return float(data["result"]["clean_price"]), data

    lo, data = clean(_RATE_LO)
    hi, _ = clean(_RATE_HI)
    if not (math.isfinite(lo) and math.isfinite(hi)) or hi - lo < _MIN_PRICE_DELTA:
        raise SystemExit(
            f"[{label}] note price did not rise with the coupon "
            f"(@{_RATE_LO:.0%}={lo:.4f}, @{_RATE_HI:.0%}={hi:.4f})"
        )
    quotes = _resolved(data, label)
    par_yield = quotes.get(_USD_5Y_QUOTE)
    if par_yield is None:
        raise SystemExit(f"[{label}] no {_USD_5Y_QUOTE} quote in the response")
    par, _ = clean(par_yield)
    if abs(par - 100.0) > _PAR_PRICE_TOLERANCE:
        raise SystemExit(
            f"[{label}] a 5Y note paying the par yield {par_yield:.4%} is not worth par: {par:.4f}"
        )
    print(
        f"  [{label}] OK @ as_of {as_of} — 5Y note clean @{_RATE_LO:.0%}={lo:.4f}, "
        f"@{_RATE_HI:.0%}={hi:.4f}; at the par yield {par_yield:.4%}: {par:.4f}; "
        f"{len(quotes)} quotes resolved"
    )


def main() -> int:
    print(f"Self-hosted smoke — orchestrator {ORCH_URL} (public market data)")
    _wait_healthy()
    print("Orchestrator healthy. Locating the seeded data-backed curves...")
    curves = _fetch_seeded_curves()
    try:
        if _GBP_CURVE in curves:
            _check_gbp(curves[_GBP_CURVE])
        else:
            print("GBP: skipped (Bank of England data off; QUANTRA_BOE_DATA=1 turns it on).")
        _check_usd(curves[_USD_CURVE])
    except _NoMarketData as exc:
        print(
            "SMOKE INCONCLUSIVE — the app is healthy and the curves are seeded, "
            "but NO market data has been ingested yet, so quote resolution "
            "failed. This is expected on an air-gapped host (the public BoE / "
            "US Treasury feeds are unreachable) or if the boot ingest has not "
            "finished. It is NOT an install/upgrade failure — do not roll "
            "back. Pricing activates once the first ingest succeeds (the "
            "daily cron keeps retrying). Check: docker compose logs "
            f"boe-ois-ingest treasury-ingest\nLast error: {exc}",
            file=sys.stderr,
        )
        return EXIT_NO_MARKET_DATA
    print("SMOKE PASSED — the data-backed curves price, input-sensitive, at par.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
