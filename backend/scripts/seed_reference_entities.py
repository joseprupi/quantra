"""Seed the REAL reference entities through the orchestrator API.

The platform is **real-data-only**: this seeder plants only genuine,
daily-updated public market data — no synthetic demo curves/products. A fresh
install therefore needs internet on first boot for the real feeds (BoE /
Treasury) to ingest before these curves resolve; that tradeoff is accepted (no
synthetic fallback).

What it seeds (all programmatic — no fixture file):

* two REAL overnight index conventions — **SONIA** (GBP) and **SOFR** (USD) —
  so the real OIS/rates curves have a forwarding index to price against;
* two REAL MD-backed curves, every pillar quote-referenced so it resolves
  server-side against the daily public feeds:
    - **"GBP SONIA OIS (BoE, daily public)"** — Bank of England SONIA OIS par
      strip (``GBP.RATES.BOE.OIS.*.PAR``, ``boe_ois`` connector);
    - **"USD Treasury (public, daily)"** — US Treasury par-yield strip
      (``USD.RATES.UST.OFFICIAL.*.YIELD``, ``treasury`` connector).

Both curves carry a ``body.local_id`` marker (``md-gbp-boe-ois`` /
``md-usd-treasury``) that matches a ``roll-curve-dates`` target, so their
``reference_date`` advances to the latest ingested business day automatically.

Opt-in (``--examples`` / ``QUANTRA_SEED_EXAMPLES=1``, the compose default):

* a marked example set ("Example · ..." curves, curve sets, vol surfaces, a
  swaption model, a credit curve, an inflation index and one trade per
  product) with inline synthetic rates; ``roll-curve-dates`` moves all of
  their dates to the latest business day (``quantra_common.demo_examples``).
* commodity examples (synthetic, from the engine's commodity examples): two
  USD discount curves, ten commodity curves (incl. a gas-style curve with
  months, quarters and a calendar year, three SYN_BAS curves priced as a
  basis to the SYN_CL curve, one of them with a quarter spread quoted versus
  the base, a calendar-month average contract and a contract built from
  monthly averages), five spot prices (one built from monthly averages, one
  priced as a basis to another by date) and twelve commodity swaps (one on
  the built spot, one on each basis curve and spot, one read one price per
  period, two futures-vs-spot swaps without and with common pricing). Their
  content is dated (2026-11-13), so they are NOT rolled. Three of the curves
  link their prices to market-data series (``quote_id``): the 26 series
  (``USD.COMMOD.<CONTRACT>.FUT.<YYYY-MM>.PRICE`` /
  ``USD.COMMOD.<CONTRACT>.AVG.<PERIOD>.PRICE``) and their 2026-11-13 values are
  seeded first; an existing, unedited example curve is moved to the links by
  one audited PATCH.
* ``--adopt <table>:<name>[@date]`` marks EXISTING entities the same way.

Deliberately NOT seeded by default:

* any synthetic data (removed — the ``synthetic-ingest`` boot step is gone too).
* ``quotes`` / ``quoteBook`` — dead surfaces (market data
  comes from the MD server; the Quote Book is a read-only catalog view).
* products (``swaps`` / ``swaptions`` / ``cds`` / bonds / …) — the persisted
  product contract is the save-graph. Products enter the DB by
  pricing + saving in the portal.

Auth / ownership
----------------
The rows land under whichever user the orchestrator resolves:

* ``QUANTRA_SEED_API_KEY`` set → sent as ``X-API-Key`` (rows belong to the
  key's user).
* otherwise → relies on ``DEV_AUTH_BYPASS=true`` on the orchestrator
  (rows belong to ``dev-user``).

Idempotent: entity names already present on the server are skipped, so the
``init-seed`` one-shot container in the ``self-hosted`` compose profile can
run it on every bring-up.

Usage::

    uv run python scripts/seed_reference_entities.py           # dev bypass
    QUANTRA_SEED_API_KEY=... uv run python scripts/seed_reference_entities.py
    QUANTRA_ORCH_URL=http://localhost:8080 uv run python scripts/seed_reference_entities.py
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import sys
from collections.abc import Callable
from datetime import date, timedelta
from http import HTTPStatus
from importlib import resources
from typing import Any

import httpx

from quantra_common import commodity_examples
from quantra_common.demo_examples import (
    MARKER_COLUMNS,
    SEED_MARKER_KEY,
    add_months,
    marker,
    read_marker,
    roll_json,
)
from quantra_common.public_data import boe_data_enabled

#: ``X-Change-Reason`` sent on every create. The ``roll-curve-dates`` job
#: registers (and keeps on the latest market-data date) only the marked
#: entities whose creation carries this reason or :data:`ADOPT_CHANGE_REASON`;
#: both must match ``quantra_md_ingester.roll``.
SEED_CHANGE_REASON = "seeded reference data (rolled daily)"
# Books, positions and the example snapshot are NOT rolled: a plain reason
# (the roll registers only entities created with SEED_CHANGE_REASON).
PORTFOLIO_HEADERS = {"X-Change-Reason": "seeded portfolio example"}
_PRODUCT_KIND_BY_PATH = {
    "/v1/swaps/ir": "swaps_ir",
    "/v1/swaps/inflation": "swaps_inflation",
    "/v1/swaptions": "swaptions",
    "/v1/bonds/fixed": "bonds_fixed",
    "/v1/bonds/floating": "bonds_floating",
    "/v1/cds": "cds",
    "/v1/equity-options": "equity_options",
    "/v1/fx-forwards": "fx_forwards",
}
ADOPT_CHANGE_REASON = "adopted as a rolling demo example"
SEED_HEADERS: dict[str, str] = {"X-Change-Reason": SEED_CHANGE_REASON}
#: ``X-Change-Reason`` of the PATCH that restates a curve seeded by an earlier
#: version whose rate helpers lack the index reference pricing now requires.
UPGRADE_CHANGE_REASON = "seeded curve restated with explicit helper conventions"
#: The PATCH that points an index seeded by an earlier version at its fixings series.
FIXINGS_SOURCE_CHANGE_REASON = "seeded index reads its fixings from a market-data series"
#: Commodity examples: a reason of their own (they are dated, never rolled).
COMMODITY_EXAMPLE_HEADERS: dict[str, str] = {
    "X-Change-Reason": "seeded commodity example (dated 2026-11-13, not rolled)"
}

#: The PATCH that moves an existing (unedited) commodity example to the
#: market-data links of this seed version.
COMMODITY_LINK_CHANGE_REASON = "seeded commodity example: prices linked to market-data series"

#: The index reference each rate-helper kind must carry to be priced.
_HELPER_INDEX_FIELD: dict[str, str] = {
    "SwapHelper": "float_index",
    "OISHelper": "overnight_index",
    "DatedOISHelper": "overnight_index",
}


def _is_unpriceable_seed(stored: dict[str, Any], curve: dict[str, Any]) -> bool:
    """True when ``stored`` is this seed's curve and a rate helper has no index reference.

    Earlier versions seeded the two data-backed curves with swap helpers that
    named no float index (pricing then used a hidden placeholder index). Such
    a helper is refused now, so the curve cannot price as stored and is
    restated. Matched on the curve's ``local_id`` marker, never on a curve a
    user created.
    """

    stored_body = stored.get("body") or {}
    if stored_body.get("local_id") != curve["body"]["local_id"]:
        return False
    for raw in stored.get("points") or []:
        if not isinstance(raw, dict):
            continue
        kind = raw.get("point_type")
        inner = raw.get("point") if isinstance(raw.get("point"), dict) else raw
        field = _HELPER_INDEX_FIELD.get(str(kind))
        if field is not None and not inner.get(field):
            return True
    return False


# Index keys that map onto backend scalar columns; every other key rides along
# inside the JSONB ``body`` so nothing in the original object is lost.
_INDEX_SCALARS = ("name", "currency", "calendar", "day_counter")

# --- Real overnight index conventions --------------------------------------
# SONIA (GBP) and SOFR (USD) are genuine market index CONVENTIONS (not
# synthetic market data): the real OIS/rates curves need a forwarding index to
# price a swap against. Shapes mirror the vetted portal fixture entries.
_REAL_INDICES: tuple[dict[str, Any], ...] = (
    {
        "id": "SONIA",
        "name": "SONIA",
        "index_type": "Overnight",
        "currency": "GBP",
        "tenor_number": 0,
        "tenor_time_unit": "Days",
        "fixing_days": 0,
        "calendar": "UnitedKingdom",
        "day_counter": "Actual365Fixed",
        "description": "Sterling Overnight Index Average",
        "fixings_source": {"kind": "series", "quote_id": "GBP.RATES.BOE.SONIA.1D.RATE"},
    },
    {
        "id": "SOFR",
        "name": "SOFR",
        "index_type": "Overnight",
        "currency": "USD",
        "tenor_number": 0,
        "tenor_time_unit": "Days",
        "fixing_days": 0,
        "calendar": "UnitedStatesGovernmentBond",
        "day_counter": "Actual360",
        "description": "Secured Overnight Financing Rate",
        "fixings_source": {"kind": "series", "quote_id": "USD.RATES.FRED.SOFR.1D.RATE"},
    },
)


# The GBP SONIA OIS quote-referencing curve. Pillars reference the Bank of
# England OIS series (``GBP.RATES.BOE.OIS.*.PAR``) ingested by the ``boe_ois``
# connector: par OIS rates the connector derives from the BoE continuously
# compounded spot (zero) curve, measured from the curve date (no spot lag),
# with an annual fixed leg. Each pillar is therefore an OISHelper on SONIA with
# the sterling OIS market conventions those rates imply: T+0 start, annual
# Act/365F fixed leg (QuantLib takes the fixed-leg day count from the index,
# SONIA = Act/365F), UK calendar, no payment lag, compounded overnight leg.
# Anchored at a fixed date; the nightly ``roll-curve-dates`` job moves this
# ``reference_date`` to the latest business day of the feed.
_GBP_OIS_REFERENCE_DATE = "2026-07-14"
_GBP_OIS_QUOTE_TENORS: tuple[tuple[int, str, str], ...] = (
    (6, "Months", "GBP.RATES.BOE.OIS.6M.PAR"),
    (1, "Years", "GBP.RATES.BOE.OIS.1Y.PAR"),
    (2, "Years", "GBP.RATES.BOE.OIS.2Y.PAR"),
    (3, "Years", "GBP.RATES.BOE.OIS.3Y.PAR"),
    (5, "Years", "GBP.RATES.BOE.OIS.5Y.PAR"),
    (7, "Years", "GBP.RATES.BOE.OIS.7Y.PAR"),
    (10, "Years", "GBP.RATES.BOE.OIS.10Y.PAR"),
    (15, "Years", "GBP.RATES.BOE.OIS.15Y.PAR"),
    (20, "Years", "GBP.RATES.BOE.OIS.20Y.PAR"),
    (25, "Years", "GBP.RATES.BOE.OIS.25Y.PAR"),
)


# The USD Treasury quote-referencing curve. Pillars reference the US Treasury
# nominal par-yield curve (``USD.RATES.UST.OFFICIAL.*.YIELD``, ``treasury``
# connector, home.treasury.gov). The par yields are bond-equivalent yields:
#
# * bills (1M, 3M, 6M): one cash flow, simple interest on an Act/365 basis
#   -> DepositHelpers, Act/365F, T+1 settlement, US government bond calendar;
# * notes and bonds (1Y and longer): a semiannual Act/Act (ISMA) coupon bond
#   priced at par. The engine's BondHelper takes a price and a FIXED coupon
#   (the coupon cannot come from a quote) and fixed schedule dates, so a
#   rolling par-yield pillar is written as a par swap helper: semiannual
#   Act/Act (Bond) fixed leg against a 6M float leg on the same, single
#   curve. The float leg forecasts and discounts on the curve being built, so
#   its value telescopes to DF(start) - DF(maturity) and each helper states
#   exactly "a semiannual bond with coupon = par yield is worth par". The
#   float index (``USD_LIBOR_6M``, the engine catalog's 6M USD index) only
#   provides that schedule; no LIBOR rate enters the curve. Its spot lag is
#   T+2, one business day later than the cash Treasury T+1.
_USD_UST_REFERENCE_DATE = "2026-07-14"
_USD_UST_DEPOSIT_TENORS: tuple[tuple[int, str, str], ...] = (
    (1, "Months", "USD.RATES.UST.OFFICIAL.1M.YIELD"),
    (3, "Months", "USD.RATES.UST.OFFICIAL.3M.YIELD"),
    (6, "Months", "USD.RATES.UST.OFFICIAL.6M.YIELD"),
)
_USD_UST_PAR_TENORS: tuple[tuple[int, str], ...] = (
    (1, "USD.RATES.UST.OFFICIAL.1Y.YIELD"),
    (2, "USD.RATES.UST.OFFICIAL.2Y.YIELD"),
    (3, "USD.RATES.UST.OFFICIAL.3Y.YIELD"),
    (5, "USD.RATES.UST.OFFICIAL.5Y.YIELD"),
    (7, "USD.RATES.UST.OFFICIAL.7Y.YIELD"),
    (10, "USD.RATES.UST.OFFICIAL.10Y.YIELD"),
    (20, "USD.RATES.UST.OFFICIAL.20Y.YIELD"),
    (30, "USD.RATES.UST.OFFICIAL.30Y.YIELD"),
)
#: The 6M index whose schedule carries the telescoping leg of the par-yield
#: helpers (see above); it must be in the engine's built-in index catalog.
UST_PAR_HELPER_INDEX = "USD_LIBOR_6M"


def _usd_treasury_demo_curve() -> dict[str, Any]:
    """The US Treasury (government) discount curve built from the daily par yields.

    Every pillar carries a ``quote_id`` into the ``USD.RATES.UST.OFFICIAL.*.YIELD``
    strip; values are resolved server-side at pricing. A government curve:
    correct for discounting Treasuries, not a SOFR swap curve. The
    ``md-usd-treasury`` ``local_id`` marker matches ``roll-curve-dates``.
    """

    bills = [
        {
            "point_type": "DepositHelper",
            "point": {
                "tenor_number": n,
                "tenor_time_unit": unit,
                "fixing_days": 1,
                "calendar": "UnitedStatesGovernmentBond",
                "business_day_convention": "Following",
                "day_counter": "Actual365Fixed",
                "quote_id": quote_id,
            },
        }
        for n, unit, quote_id in _USD_UST_DEPOSIT_TENORS
    ]
    notes = [
        {
            "point_type": "SwapHelper",
            "point": {
                "tenor_number": n,
                "tenor_time_unit": "Years",
                "calendar": "UnitedStatesGovernmentBond",
                "sw_fixed_leg_frequency": "Semiannual",
                "sw_fixed_leg_convention": "Following",
                "sw_fixed_leg_day_counter": "ActualActualBond",
                "float_index": {"id": UST_PAR_HELPER_INDEX},
                "spread": 0.0,
                "fwd_start_days": 0,
                "quote_id": quote_id,
            },
        }
        for n, quote_id in _USD_UST_PAR_TENORS
    ]
    return {
        "name": "USD Treasury (public, daily)",
        "currency": "USD",
        "day_counter": "Actual365Fixed",
        "reference_date": _USD_UST_REFERENCE_DATE,
        "points": [*bills, *notes],
        "body": {
            "role": "discount",
            "interpolator": "LogLinear",
            "bootstrap_trait": "Discount",
            "description": (
                "US Treasury government curve from the daily US Treasury par "
                "yield curve (USD.RATES.UST.OFFICIAL.*.YIELD, home.treasury.gov), "
                "resolved at the pricing date. Bills (1M-6M): Act/365F simple "
                "yields, T+1. Notes and bonds (1Y-30Y): each pillar states that a "
                "semiannual Act/Act coupon bond paying the par yield is worth par, "
                "written as a single-curve par swap whose 6M leg telescopes to "
                f"DF(start) - DF(maturity) (index {UST_PAR_HELPER_INDEX} gives that "
                "leg its schedule only; spot lag T+2). Use it to discount "
                "Treasuries; it is not a SOFR swap curve."
            ),
            "local_id": "md-usd-treasury",
        },
    }


def _gbp_ois_demo_curve() -> dict[str, Any]:
    """The GBP SONIA OIS discount and forwarding curve from the Bank of England feed.

    Every pillar carries a ``quote_id`` into the ``GBP.RATES.BOE.OIS.*.PAR``
    strip (par OIS rates derived from the BoE SONIA OIS spot curve), bootstrapped
    with OISHelpers on SONIA. Resolved server-side at pricing.
    """

    points = [
        {
            "point_type": "OISHelper",
            "point": {
                "tenor_number": n,
                "tenor_time_unit": unit,
                "overnight_index": {"id": "SONIA"},
                "settlement_days": 0,
                "calendar": "UnitedKingdom",
                "fixed_leg_frequency": "Annual",
                "fixed_leg_convention": "ModifiedFollowing",
                "fixed_leg_day_counter": "Actual365Fixed",
                "payment_lag": 0,
                "averaging_method": "Compound",
                "lookback_days": 0,
                "lockout_days": 0,
                "apply_observation_shift": False,
                "quote_id": quote_id,
            },
        }
        for n, unit, quote_id in _GBP_OIS_QUOTE_TENORS
    ]
    return {
        "name": "GBP SONIA OIS (BoE, daily public)",
        "currency": "GBP",
        "day_counter": "Actual365Fixed",
        "reference_date": _GBP_OIS_REFERENCE_DATE,
        "points": points,
        "body": {
            "role": "discount",
            "interpolator": "LogLinear",
            "bootstrap_trait": "Discount",
            "description": (
                "GBP SONIA OIS curve from the Bank of England OIS spot curve: par "
                "OIS rates derived from the published zero rates "
                "(GBP.RATES.BOE.OIS.*.PAR), ingested daily and resolved at the "
                "pricing date. Bootstrapped with SONIA OIS helpers: T+0 start, "
                "annual Act/365F fixed leg, UK calendar, no payment lag, "
                "compounded overnight leg. Discounts and forwards SONIA."
            ),
            "local_id": "md-gbp-boe-ois",
        },
    }


# --- Demo examples (opt-in: ``--examples`` / QUANTRA_SEED_EXAMPLES=1) --------
#
# A small coherent set of example entities with INLINE rates so every product
# page has something that prices on the default As-Of. Every entity carries
# the ``seed_example`` marker (quantra_common.demo_examples): the daily
# ``roll-curve-dates`` job moves all of their dates to the latest ingested
# business day (curve reference_date, trade start/maturity keeping the tenor,
# CPI fixings by whole months). Written here against a canonical anchor; the
# boot roll moves them to today's date. Rates are the synthetic demo values
# the portal's example set has always carried (labelled "synthetic").
#
# Trades start one week after the anchor so no float coupon ever needs a
# historical fixing (fixings-free by construction after any roll).
EXAMPLE_ANCHOR = date(2025, 1, 15)
_EX = "Example · "
_SYNTHETIC_NOTE = (
    "Synthetic demo data (illustrative rates, not market quotes); "
    "dates follow the latest ingested business day."
)

_EXAMPLE_INDICES: tuple[dict[str, Any], ...] = (
    {
        "id": "ESTR",
        "name": "ESTR",
        "index_type": "Overnight",
        "currency": "EUR",
        "tenor_number": 0,
        "tenor_time_unit": "Days",
        "fixing_days": 0,
        "calendar": "TARGET",
        "day_counter": "Actual360",
        "description": "Euro Short-Term Rate",
    },
    {
        "id": "EURIBOR_6M",
        "name": "Euribor",
        "index_type": "Ibor",
        "currency": "EUR",
        "tenor_number": 6,
        "tenor_time_unit": "Months",
        "fixing_days": 2,
        "calendar": "TARGET",
        "business_day_convention": "ModifiedFollowing",
        "day_counter": "Actual360",
        "end_of_month": False,
        "description": "Euribor 6M",
    },
)
# The example indices above carry no fixings source: the example trades and
# curves are self-contained (a fixing on the pricing date would replace the
# example curve's forecast, also inside its helpers, and move the examples
# away from their own curve). The example BOOKS read ESTR and Euribor 6M
# fixings from series through their own index rows (``seed_demo_books.py``,
# "... with fixings (books)").

# The market-data series index fixings are read from (``fixings_source``):
# SONIA and SOFR (the real indices above), and ESTR and Euribor 6M for the
# example books' indices. The ingest jobs fill them (FRED needs FRED_API_KEY;
# the Euribor one is synthetic); the seed only makes sure each series exists,
# since an index may only name a series of the catalog.
# Series of the Bank of England feeds (``boe``, ``boe_ois``, ``boe_sonia``),
# loaded only with ``QUANTRA_BOE_DATA=1``.
BOE_SERIES_PREFIX = "GBP.RATES.BOE."

FIXING_SERIES: tuple[dict[str, str], ...] = (
    {
        "canonical_id": "GBP.RATES.BOE.SONIA.1D.RATE",
        "asset_class": "RATES",
        "currency": "GBP",
        "description": "Bank of England Sterling Overnight Index Average (SONIA)",
    },
    {
        "canonical_id": "USD.RATES.FRED.SOFR.1D.RATE",
        "asset_class": "RATES",
        "currency": "USD",
        "description": "Secured Overnight Financing Rate",
    },
    {
        "canonical_id": "EUR.RATES.FRED.ECBESTRVOLWGTTRMDMNRT.1D.RATE",
        "asset_class": "RATES",
        "currency": "EUR",
        "description": "Euro short-term rate (ESTR) from FRED",
    },
    {
        "canonical_id": "EUR.RATES.SYN.EURIBOR6M.1D.RATE",
        "asset_class": "RATES",
        "currency": "EUR",
        "description": "Euribor 6M daily fixing (SYNTHETIC, not the EMMI publication)",
    },
)

# Inflation index with the CPI history the ZCIIS example needs (3M lag,
# linear interpolation => the two months before the start month). Marked, so
# the fixings move with the trade.
_EX_HICP_INDEX = "EUHICP_EXAMPLE"


def _d(offset_days: int = 0, *, months: int = 0) -> str:
    base = EXAMPLE_ANCHOR + timedelta(days=offset_days)
    return add_months(base, months).isoformat()


def _month_start(months: int) -> str:
    return add_months(EXAMPLE_ANCHOR.replace(day=1), months).isoformat()


def _ois_points(
    *,
    index_id: str,
    calendar: str,
    day_counter: str,
    settlement_days: int,
    on_rate: float,
    pillars: tuple[tuple[int, str, float], ...],
) -> list[dict[str, Any]]:
    points: list[dict[str, Any]] = [
        {
            "point_type": "DepositHelper",
            "point": {
                "tenor_number": 1,
                "tenor_time_unit": "Days",
                "fixing_days": 0,
                "calendar": calendar,
                "business_day_convention": "ModifiedFollowing",
                "day_counter": day_counter,
                "rate": on_rate,
            },
        }
    ]
    for n, unit, rate in pillars:
        points.append(
            {
                "point_type": "OISHelper",
                "point": {
                    "tenor_number": n,
                    "tenor_time_unit": unit,
                    "settlement_days": settlement_days,
                    "overnight_index": {"id": index_id},
                    "calendar": calendar,
                    "fixed_leg_frequency": "Annual",
                    "fixed_leg_convention": "ModifiedFollowing",
                    "fixed_leg_day_counter": day_counter,
                    "rate": rate,
                },
            }
        )
    return points


def _zciis_point(years: int, rate: float) -> dict[str, Any]:
    """A ZCIIS curve pillar in the portal's helper shape, conventions explicit.

    ``observation_interpolation`` Linear = the example swap's own CPI
    interpolation (the pricer's default for a bare point); the inflation page
    copies these points verbatim, so its inline price equals the saved trade's.
    """

    return {
        "point_type": "ZeroCouponInflationSwapHelper",
        "point": {
            "tenor": {"n": years, "unit": "Years"},
            "quote_value": rate,
            "swap_observation_lag": {"n": 3, "unit": "Months"},
            "calendar": "TARGET",
            "payment_convention": "ModifiedFollowing",
            "day_counter": "Actual365Fixed",
            "observation_interpolation": "Linear",
        },
    }


def _example_curve(
    name: str, currency: str, role: str, points: list[dict[str, Any]], description: str
) -> dict[str, Any]:
    return {
        "name": name,
        "currency": currency,
        "day_counter": "Actual365Fixed",
        "reference_date": EXAMPLE_ANCHOR.isoformat(),
        "points": points,
        "body": {
            "role": role,
            "interpolator": "LogLinear",
            "bootstrap_trait": "Discount",
            "description": f"{description} {_SYNTHETIC_NOTE}",
            SEED_MARKER_KEY: marker(EXAMPLE_ANCHOR),
        },
    }


def example_curves() -> dict[str, dict[str, Any]]:
    """The example curves keyed by a short local key."""

    eur_disc = _ois_points(
        index_id="ESTR",
        calendar="TARGET",
        day_counter="Actual360",
        settlement_days=2,
        on_rate=0.029,
        pillars=(
            (1, "Weeks", 0.0288),
            (1, "Months", 0.0285),
            (3, "Months", 0.0278),
            (6, "Months", 0.0265),
            (1, "Years", 0.025),
            (2, "Years", 0.024),
            (5, "Years", 0.0235),
            (10, "Years", 0.0255),
            (20, "Years", 0.027),
            (30, "Years", 0.0265),
        ),
    )
    eur_fwd: list[dict[str, Any]] = [
        {
            "point_type": "DepositHelper",
            "point": {
                "tenor_number": 6,
                "tenor_time_unit": "Months",
                "fixing_days": 2,
                "calendar": "TARGET",
                "business_day_convention": "ModifiedFollowing",
                "day_counter": "Actual360",
                "rate": 0.0275,
            },
        }
    ]
    for years, rate in (
        (1, 0.026),
        (2, 0.025),
        (3, 0.0245),
        (5, 0.0242),
        (7, 0.0255),
        (10, 0.027),
        (15, 0.028),
        (20, 0.0285),
        (30, 0.028),
    ):
        eur_fwd.append(
            {
                "point_type": "SwapHelper",
                "point": {
                    "tenor_number": years,
                    "tenor_time_unit": "Years",
                    "calendar": "TARGET",
                    "sw_fixed_leg_frequency": "Annual",
                    "sw_fixed_leg_convention": "ModifiedFollowing",
                    "sw_fixed_leg_day_counter": "Thirty360",
                    "float_index": {"id": "EURIBOR_6M"},
                    "spread": 0,
                    "fwd_start_days": 0,
                    "rate": rate,
                },
            }
        )
    usd_disc = _ois_points(
        index_id="SOFR",
        calendar="UnitedStatesGovernmentBond",
        day_counter="Actual360",
        settlement_days=2,
        on_rate=0.0435,
        pillars=(
            (1, "Weeks", 0.0433),
            (1, "Months", 0.043),
            (3, "Months", 0.0425),
            (6, "Months", 0.0415),
            (1, "Years", 0.04),
            (2, "Years", 0.038),
            (5, "Years", 0.037),
            (10, "Years", 0.039),
            (30, "Years", 0.041),
        ),
    )
    usd_div: list[dict[str, Any]] = [
        {
            "point_type": "DepositHelper",
            "point": {
                "tenor_number": n,
                "tenor_time_unit": "Years",
                "fixing_days": 0,
                "calendar": "UnitedStates",
                "business_day_convention": "ModifiedFollowing",
                "day_counter": "Actual365Fixed",
                "rate": 0.012,
            },
        }
        for n in (1, 2, 5)
    ]
    hicp_points = [
        _zciis_point(years, rate)
        for years, rate in (
            (1, 0.019),
            (2, 0.0195),
            (5, 0.0205),
            (10, 0.0215),
            (20, 0.022),
            (30, 0.0222),
        )
    ]
    curves = {
        "eur_disc": _example_curve(
            f"{_EX}EUR ESTR discount", "EUR", "discount", eur_disc, "EUR OIS discount curve (ESTR)."
        ),
        "eur_fwd": _example_curve(
            f"{_EX}EUR Euribor 6M forward",
            "EUR",
            "projection",
            eur_fwd,
            "EUR Euribor 6M forwarding curve.",
        ),
        "usd_disc": _example_curve(
            f"{_EX}USD SOFR discount", "USD", "discount", usd_disc, "USD OIS discount curve (SOFR)."
        ),
        "usd_div": _example_curve(
            f"{_EX}USD equity dividend (flat 1.2%)",
            "USD",
            "dividend",
            usd_div,
            "Flat dividend-yield curve for the equity option example.",
        ),
        "eur_hicp": _example_curve(
            f"{_EX}EUR HICP zero inflation",
            "EUR",
            "inflation",
            hicp_points,
            "EUR zero-coupon inflation curve (ZCIIS pillars).",
        ),
    }
    curves["eur_hicp"]["body"]["interpolator"] = "Linear"
    return curves


def example_hicp_index() -> dict[str, Any]:
    return {
        "name": _EX_HICP_INDEX,
        "kind": "Inflation",
        "currency": "EUR",
        "calendar": "TARGET",
        "day_counter": "Actual365Fixed",
        "body": {
            "index_id": _EX_HICP_INDEX,
            "family_name": "EU HICP",
            "frequency": "Monthly",
            "availability_lag": {"n": 2, "unit": "Months"},
            "observation_lag": {"n": 3, "unit": "Months"},
            "interpolated": True,
            "revised": False,
            "kind": "ZeroInflation",
            "description": f"EU HICP index for the inflation swap example. {_SYNTHETIC_NOTE}",
            "fixings": [
                {"date": _month_start(-3), "value": 108.4},
                {"date": _month_start(-2), "value": 108.6},
                {"date": _month_start(-1), "value": 108.9},
            ],
            SEED_MARKER_KEY: marker(EXAMPLE_ANCHOR),
        },
    }


def example_vol_surfaces() -> dict[str, dict[str, Any]]:
    return {
        "swaption": {
            "name": f"{_EX}EUR swaption normal vol (flat 72 bp)",
            "kind": "SwaptionVolSpec",
            "payload": {
                "base": {
                    "reference_date": EXAMPLE_ANCHOR.isoformat(),
                    "calendar": "TARGET",
                    "business_day_convention": "ModifiedFollowing",
                    "day_counter": "Actual365Fixed",
                    "volatility_type": "Normal",
                    "constant_vol": 0.0072,
                },
                SEED_MARKER_KEY: marker(EXAMPLE_ANCHOR),
            },
        },
        "equity": {
            "name": f"{_EX}Equity Black vol (flat 20%)",
            "kind": "BlackVolSpec",
            "payload": {
                "base": {
                    "reference_date": EXAMPLE_ANCHOR.isoformat(),
                    "calendar": "NullCalendar",
                    "business_day_convention": "Following",
                    "day_counter": "Actual365Fixed",
                    "constant_vol": 0.20,
                },
                SEED_MARKER_KEY: marker(EXAMPLE_ANCHOR),
            },
        },
    }


def example_credit_curve() -> dict[str, Any]:
    return {
        "name": f"{_EX}EUR corporate senior (par spreads)",
        "reference_entity": "EXAMPLE_CORP",
        "currency": "EUR",
        "seniority": "SeniorUnsecured",
        "source": "manual",
        "recovery_rate": 0.4,
        "body": {
            # Both shapes on every point: the pricer reads ``quoted_par_spread``,
            # the portal's credit-curve store (CDS page "saved credit curve",
            # Credit Curves editor) reads ``tenor_number`` / ``tenor_time_unit``
            # / ``spread``.
            "points": [
                {
                    "tenor_number": years,
                    "tenor_time_unit": "Years",
                    "quote_type": "ParSpread",
                    "spread": spread,
                    "quoted_par_spread": spread,
                }
                for years, spread in ((1, 0.008), (3, 0.010), (5, 0.012), (7, 0.0135))
            ],
            "description": _SYNTHETIC_NOTE,
            SEED_MARKER_KEY: marker(EXAMPLE_ANCHOR),
        },
    }


# Conventions every example writes explicitly, in the engine enum names the
# product pages put on the wire: the saved trade and the portal form describe
# the same deal, so a by-reference price (the saved trade) and an inline price
# of the unedited form agree.
def _sched(frequency: str, start: str, end: str) -> dict[str, Any]:
    return {
        "calendar": "TARGET",
        "effective_date": start,
        "termination_date": end,
        "frequency": frequency,
        "convention": "ModifiedFollowing",
        "termination_date_convention": "ModifiedFollowing",
        "date_generation_rule": "Forward",
    }


def _wire_sched(sched: dict[str, Any]) -> dict[str, Any]:
    """The trade-body schedule (dates live on the trade, not the leg)."""

    return {k: v for k, v in sched.items() if k not in {"effective_date", "termination_date"}}


_EX_FIXED_BOND = {
    "face_amount": 100.0,
    "coupon_rate": 0.0525,
    "settlement_days": 2,
    "redemption": 100.0,
    "frequency": "Semiannual",
    "calendar": "UnitedStates",
    "convention": "Unadjusted",
    "termination_date_convention": "Unadjusted",
    "date_generation_rule": "Backward",
    "end_of_month": False,
    "accrual_day_counter": "ActualActualBond",
    "payment_convention": "Following",
    "yield": {"day_counter": "Actual360", "compounding": "Compounded", "frequency": "Annual"},
}

_EX_FRN = {
    "face_amount": 100.0,
    "spread": 0.005,
    "fixing_days": 2,
    "in_arrears": False,
    "settlement_days": 2,
    "redemption": 100.0,
    "frequency": "Semiannual",
    "calendar": "TARGET",
    "convention": "ModifiedFollowing",
    "termination_date_convention": "ModifiedFollowing",
    "date_generation_rule": "Forward",
    "end_of_month": False,
    "accrual_day_counter": "Actual360",
    "payment_convention": "ModifiedFollowing",
    "yield": {"day_counter": "Actual360", "compounding": "Compounded", "frequency": "Annual"},
}

_EX_CDS_SCHEDULE = {
    "calendar": "TARGET",
    "frequency": "Quarterly",
    "convention": "Following",
    "termination_date_convention": "Unadjusted",
    "date_generation_rule": "TwentiethIMM",
    "end_of_month": False,
}


def _eur_swap_legs(start: str, end: str) -> dict[str, Any]:
    """The legs of a EUR swap against Euribor 6M: annual 30/360 fixed, semiannual Act/360."""

    return {
        "fixed_leg": {
            "day_counter": "Thirty360",
            "payment_convention": "ModifiedFollowing",
            "schedule": _wire_sched(_sched("Annual", start, end)),
        },
        "floating_leg": {
            "spread": 0.0,
            "day_counter": "Actual360",
            "payment_convention": "ModifiedFollowing",
            "schedule": _wire_sched(_sched("Semiannual", start, end)),
        },
    }


def example_trades(ids: dict[str, str]) -> list[tuple[str, str, dict[str, Any]]]:
    """``(path, name, request)`` per example trade; ``ids`` = created entity ids.

    Each body is what the product page's save flow writes for the matching
    portal form (:func:`example_portal_rows`), conventions explicit.
    """

    mk = {SEED_MARKER_KEY: marker(EXAMPLE_ANCHOR)}
    start = _d(7)
    swap_end = _d(7, months=60)
    swaption_start, swaption_end = _d(4, months=12), _d(4, months=72)
    return [
        (
            "/v1/swaps/ir",
            f"{_EX}EUR 5Y payer swap vs Euribor 6M",
            {
                "notional": 10_000_000.0,
                "fixed_rate": 0.025,
                "swap_type": "Payer",
                "effective_date": start,
                "termination_date": swap_end,
                **_eur_swap_legs(start, swap_end),
                "pricing": {"curve_set_id": ids["cs_eur"], "index_id": ids["idx_EURIBOR_6M"]},
                **mk,
            },
        ),
        (
            "/v1/swaptions",
            f"{_EX}EUR 1Y x 5Y payer swaption",
            {
                "notional": 10_000_000.0,
                "strike": 0.025,
                "swap_type": "Payer",
                "exercise_type": "European",
                "settlement_type": "Physical",
                "settlement_method": "PhysicalOTC",
                "exercise_date": _d(months=12),
                "effective_date": swaption_start,
                "termination_date": swaption_end,
                **_eur_swap_legs(swaption_start, swaption_end),
                "pricing": {
                    "curve_set_id": ids["cs_eur"],
                    "index_id": ids["idx_EURIBOR_6M"],
                    "vol_surface_id": ids["vol_swaption"],
                    "swaption_model_id": ids["model_bachelier"],
                },
                **mk,
            },
        ),
        (
            "/v1/bonds/fixed",
            f"{_EX}USD 10Y 5.25% fixed bond",
            {
                **_EX_FIXED_BOND,
                "issue_date": start,
                "effective_date": start,
                "termination_date": _d(7, months=120),
                "pricing": {"curve_set_id": ids["cs_usd"]},
                **mk,
            },
        ),
        (
            "/v1/bonds/floating",
            f"{_EX}EUR 3Y FRN Euribor 6M + 50 bp",
            {
                **_EX_FRN,
                "issue_date": start,
                "effective_date": start,
                "termination_date": _d(7, months=36),
                "pricing": {"curve_set_id": ids["cs_eur"], "index_id": ids["idx_EURIBOR_6M"]},
                **mk,
            },
        ),
        (
            "/v1/cds",
            f"{_EX}EUR 5Y CDS protection buyer",
            {
                "side": "Buyer",
                "notional": 10_000_000.0,
                "running_coupon": 0.01,
                "day_counter": "Actual360",
                "business_day_convention": "Following",
                "schedule": {
                    **_EX_CDS_SCHEDULE,
                    "effective_date": start,
                    "termination_date": _d(7, months=60),
                },
                "pricing": {
                    "discount_curve_id": ids["eur_disc"],
                    "credit_curve_id": ids["credit"],
                },
                **mk,
            },
        ),
        (
            "/v1/equity-options",
            f"{_EX}1Y ATM equity call (spot 100)",
            {
                "option": {
                    "trade_id": "example-equity-call",
                    "option_type": "Call",
                    "strike": 100.0,
                    "quantity": 1.0,
                    "multiplier": 1.0,
                    "exercise_type": "European",
                    "expiry_date": _d(months=12),
                    "settlement": "Physical",
                },
                "pricing": {
                    "curves": [
                        {"curve_id": ids["usd_disc"], "role": "discount"},
                        {"curve_id": ids["usd_div"], "role": "dividend"},
                    ],
                    "vol_surface_id": ids["vol_equity"],
                    "spot": {"value": 100.0},
                },
                **mk,
            },
        ),
        (
            "/v1/swaps/inflation",
            f"{_EX}EUR 5Y zero-coupon inflation swap",
            {
                "swap_kind": "zero_coupon",
                "swaps": [{"zero_coupon_inflation_swap": _ex_zciis(start)}],
                "pricing": {
                    "curves": [
                        {"curve_id": ids["eur_disc"], "role": "nominal"},
                        {"curve_id": ids["eur_hicp"], "role": "inflation"},
                    ],
                    "inflation_index_id": ids["idx_hicp"],
                },
                **mk,
            },
        ),
    ]


def _ex_zciis(start: str) -> dict[str, Any]:
    return {
        "swap_type": "Payer",
        "notional": 5_000_000.0,
        "start_date": start,
        "maturity_date": _d(7, months=60),
        "fixed_calendar": "TARGET",
        "fixed_convention": "ModifiedFollowing",
        "day_counter": "Actual365Fixed",
        "fixed_rate": 0.0217,
        "inflation_index_id": _EX_HICP_INDEX,
        "observation_lag": {"n": 3, "unit": "Months"},
        "observation_interpolation": "Linear",
        "adjust_observation_dates": False,
        "inflation_calendar": "NullCalendar",
        "inflation_convention": "Following",
    }


# --- Portal "Save" rows for the example trades -------------------------------
#
# A product page lists the rows its save flow writes into the product's own
# table: ``request.__wrapper__ = true`` + ``local_id`` (the route key, also the
# row ``name``) + the display ``name`` + the page's form request + ``appId`` /
# ``appGraph`` (the saved trade the page prices BY REFERENCE while the form is
# unedited). The seeded trades alone are invisible to the portal; these rows
# make each one listed, openable and priceable with one click. They carry the
# marker, so ``roll-curve-dates`` moves their form dates with the trade.
#
# ``appGraph`` names only the trade (plus empty reference ids): the page's
# re-save PATCHes every id it finds there, and the example curve set / index /
# credit curve / surfaces are shared by several examples, so a visitor's
# edit-and-save creates its own copies instead of rewiring the shared set.

_PORTAL_ROW_IDS: dict[str, str] = {
    "/v1/swaps/ir": "example-ir-swap",
    "/v1/swaptions": "example-swaption",
    "/v1/bonds/fixed": "example-fixed-bond",
    "/v1/bonds/floating": "example-floating-bond",
    "/v1/cds": "example-cds",
    "/v1/equity-options": "example-equity-option",
    "/v1/swaps/inflation": "example-inflation-swap",
}


def _form_curve(curve: dict[str, Any], role_id: str) -> dict[str, Any]:
    """An example curve as the pages hold it in ``pricing.curves`` (inline copy)."""

    return {
        "id": role_id,
        "day_counter": curve["day_counter"],
        "interpolator": curve["body"]["interpolator"],
        "bootstrap_trait": curve["body"]["bootstrap_trait"],
        "reference_date": curve["reference_date"],
        "points": curve["points"],
    }


def example_portal_rows(
    ids: dict[str, str], trades: list[tuple[str, str, dict[str, Any]]]
) -> list[tuple[str, dict[str, Any]]]:
    """``(path, row)`` per example trade: the portal Save row pointing at it."""

    curves = example_curves()
    surfaces = example_vol_surfaces()
    by_path = {path: (name, req) for path, name, req in trades}
    now = f"{EXAMPLE_ANCHOR.isoformat()}T00:00:00Z"
    mk = {SEED_MARKER_KEY: marker(EXAMPLE_ANCHOR)}
    asof = EXAMPLE_ANCHOR.isoformat()

    def row(
        path: str,
        form: dict[str, Any],
        graph: Callable[[str], dict[str, Any]],
        *,
        flat: bool,
    ) -> tuple[str, dict[str, Any]]:
        name, _req = by_path[path]
        local_id = _PORTAL_ROW_IDS[path]
        trade_id = ids[f"trade:{name}"]
        common = {
            "__wrapper__": True,
            "local_id": local_id,
            "name": name,
            "createdAt": now,
            "updatedAt": now,
            "appId": trade_id,
            "appGraph": graph(trade_id),
            **mk,
        }
        request = {**form, **common} if flat else {**common, "request": form}
        return path, {"name": local_id, "request": request}

    rows: list[tuple[str, dict[str, Any]]] = []

    # IR swap (vanilla): the page's legacy request shape.
    _, swap = by_path["/v1/swaps/ir"]
    s, e = swap["effective_date"], swap["termination_date"]
    rows.append(
        row(
            "/v1/swaps/ir",
            {
                "pricing": {
                    "as_of_date": asof,
                    "curves": [
                        _form_curve(curves["eur_disc"], "discount"),
                        _form_curve(curves["eur_fwd"], "forward"),
                    ],
                },
                "swaps": [
                    {
                        "vanilla_swap": {
                            "swap_type": swap["swap_type"],
                            "fixed_leg": {
                                "notional": swap["notional"],
                                "rate": swap["fixed_rate"],
                                "day_counter": "Thirty360",
                                "payment_convention": "ModifiedFollowing",
                                "schedule": _sched("Annual", s, e),
                            },
                            "floating_leg": {
                                "notional": swap["notional"],
                                "spread": 0.0,
                                "day_counter": "Actual360",
                                "payment_convention": "ModifiedFollowing",
                                "fixing_days": 2,
                                "in_arrears": False,
                                "schedule": _sched("Semiannual", s, e),
                                "index": {"id": "EURIBOR_6M"},
                            },
                        },
                        "forwarding_curve": "forward",
                    }
                ],
                "include_flows": True,
            },
            lambda tid: {"swapId": tid, "curveSetId": "", "curveIds": {}},
            flat=False,
        )
    )

    # Swaption (European, physical) on the EUR set, flat normal vol, Bachelier.
    _, swpt = by_path["/v1/swaptions"]
    s, e = swpt["effective_date"], swpt["termination_date"]
    rows.append(
        row(
            "/v1/swaptions",
            {
                "pricing": {
                    "as_of_date": asof,
                    "curves": [
                        _form_curve(curves["eur_disc"], "discount"),
                        _form_curve(curves["eur_fwd"], "forward"),
                    ],
                    "vol_surfaces": [
                        {
                            "id": surfaces["swaption"]["name"],
                            "payload": {"base": surfaces["swaption"]["payload"]["base"]},
                        }
                    ],
                    "models": [
                        {
                            "id": f"{_EX}Bachelier (normal vol)",
                            "payload": {"model_type": "Bachelier"},
                        }
                    ],
                },
                "swaptions": [
                    {
                        "swaption": {
                            "exercise_type": swpt["exercise_type"],
                            "settlement_type": swpt["settlement_type"],
                            "settlement_method": swpt["settlement_method"],
                            "exercise_date": swpt["exercise_date"],
                            "underlying": {
                                "swap_type": swpt["swap_type"],
                                "fixed_leg": {
                                    "notional": swpt["notional"],
                                    "rate": swpt["strike"],
                                    "day_counter": "Thirty360",
                                    "payment_convention": "ModifiedFollowing",
                                    "schedule": _sched("Annual", s, e),
                                },
                                "floating_leg": {
                                    "notional": swpt["notional"],
                                    "spread": 0.0,
                                    "day_counter": "Actual360",
                                    "payment_convention": "ModifiedFollowing",
                                    "fixing_days": 2,
                                    "in_arrears": False,
                                    "schedule": _sched("Semiannual", s, e),
                                    "index": {"id": "EURIBOR_6M"},
                                },
                            },
                        }
                    }
                ],
            },
            lambda tid: {
                "swaptionId": tid,
                "curveSetId": "",
                "volSurfaceId": "",
                "swaptionModelId": "",
                "curveIds": {},
            },
            flat=False,
        )
    )

    # Fixed bond: the bond pages store a flat form record.
    _, fb = by_path["/v1/bonds/fixed"]
    rows.append(
        row(
            "/v1/bonds/fixed",
            {
                "settlementDays": fb["settlement_days"],
                "faceAmount": fb["face_amount"],
                "couponRate": fb["coupon_rate"],
                "accrualDayCounter": fb["accrual_day_counter"],
                "paymentConvention": fb["payment_convention"],
                "redemption": fb["redemption"],
                "issueDate": fb["issue_date"],
                "effectiveDate": fb["effective_date"],
                "terminationDate": fb["termination_date"],
                "frequency": fb["frequency"],
                "calendar": fb["calendar"],
                "convention": fb["convention"],
                "terminationDateConvention": fb["termination_date_convention"],
                "endOfMonth": fb["end_of_month"],
                "dateGenerationRule": fb["date_generation_rule"],
                "discountCurveId": ids["usd_disc"],
                "yieldDayCounter": fb["yield"]["day_counter"],
                "yieldCompounding": fb["yield"]["compounding"],
                "yieldFrequency": fb["yield"]["frequency"],
                "id": _PORTAL_ROW_IDS["/v1/bonds/fixed"],
            },
            lambda tid: {"bondId": tid, "curveSetId": "", "curveIds": {}},
            flat=True,
        )
    )

    # Floating bond on Euribor 6M (projection on the forward curve).
    _, frn = by_path["/v1/bonds/floating"]
    rows.append(
        row(
            "/v1/bonds/floating",
            {
                "settlementDays": frn["settlement_days"],
                "faceAmount": frn["face_amount"],
                "spread": frn["spread"],
                "accrualDayCounter": frn["accrual_day_counter"],
                "paymentConvention": frn["payment_convention"],
                "fixingDays": frn["fixing_days"],
                "inArrears": frn["in_arrears"],
                "redemption": frn["redemption"],
                "issueDate": frn["issue_date"],
                "effectiveDate": frn["effective_date"],
                "terminationDate": frn["termination_date"],
                "frequency": frn["frequency"],
                "frequencyFollowsIndex": True,
                "calendar": frn["calendar"],
                "convention": frn["convention"],
                "terminationDateConvention": frn["termination_date_convention"],
                "endOfMonth": frn["end_of_month"],
                "dateGenerationRule": frn["date_generation_rule"],
                "indexRefId": "EURIBOR_6M",
                "indexPeriodNumber": 6,
                "indexPeriodTimeUnit": "Months",
                "indexSettlementDays": 2,
                "indexCalendar": "TARGET",
                "indexBusinessDayConvention": "ModifiedFollowing",
                "indexEndOfMonth": False,
                "indexDayCounter": "Actual360",
                "discountCurveId": ids["eur_disc"],
                "forecastCurveId": ids["eur_fwd"],
                "useSameCurve": False,
                "id": _PORTAL_ROW_IDS["/v1/bonds/floating"],
            },
            lambda tid: {"bondId": tid, "curveSetId": "", "indexId": "", "curveIds": {}},
            flat=True,
        )
    )

    # CDS: discount curve inline, the saved example credit curve by its store
    # id (the credit-curve store keys on the row name).
    _, cds = by_path["/v1/cds"]
    credit = example_credit_curve()
    rows.append(
        row(
            "/v1/cds",
            {
                "pricing": {
                    "as_of_date": asof,
                    "curves": [_form_curve(curves["eur_disc"], "discount")],
                },
                "cds_list": [
                    {
                        "cds": {
                            "side": cds["side"],
                            "notional": cds["notional"],
                            "running_coupon": cds["running_coupon"],
                            "day_counter": cds["day_counter"],
                            "business_day_convention": cds["business_day_convention"],
                            "schedule": dict(cds["schedule"]),
                        },
                        "credit_curve_id": credit["name"],
                    }
                ],
            },
            lambda tid: {"cdsId": tid, "curveSetId": "", "creditCurveId": "", "curveIds": {}},
            flat=False,
        )
    )

    # Equity option: discount + dividend inline, the saved flat Black surface
    # by its store id (the vol-surface store keys on the row name).
    _, eq = by_path["/v1/equity-options"]
    opt = eq["option"]
    rows.append(
        row(
            "/v1/equity-options",
            {
                "pricing": {
                    "as_of_date": asof,
                    "curves": [
                        _form_curve(curves["usd_disc"], "discount"),
                        _form_curve(curves["usd_div"], "dividend"),
                    ],
                    "vol_surfaces": [{"id": surfaces["equity"]["name"]}],
                },
                "options": [
                    {
                        "trade_id": opt["trade_id"],
                        "option_type": opt["option_type"],
                        "expiry_date": opt["expiry_date"],
                        "strike": opt["strike"],
                        "quantity": opt["quantity"],
                        "multiplier": opt["multiplier"],
                        "settlement_type": opt["settlement"],
                        "underlying": {
                            "underlying_id": "EXAMPLE_EQ",
                            "spot": eq["pricing"]["spot"]["value"],
                            "currency": "USD",
                        },
                    }
                ],
            },
            lambda tid: {"equityOptionId": tid, "volSurfaceId": "", "curveIds": {}},
            flat=False,
        )
    )

    # Zero-coupon inflation swap: discount inline + the HICP curve + index.
    _, inf = by_path["/v1/swaps/inflation"]
    hicp_curve = curves["eur_hicp"]
    hicp_index = example_hicp_index()
    rows.append(
        row(
            "/v1/swaps/inflation",
            {
                "pricing": {
                    "as_of_date": asof,
                    "curves": [_form_curve(curves["eur_disc"], "discount")],
                    "inflation_curves": [
                        {
                            "id": "inflation",
                            "kind": "ZeroInflation",
                            "reference_date": hicp_curve["reference_date"],
                            "day_counter": "Actual365Fixed",
                            "interpolator": "Linear",
                            "calendar": "TARGET",
                            "business_day_convention": "ModifiedFollowing",
                            "allow_extrapolation": True,
                            "points": [dict(p) for p in hicp_curve["points"]],
                        }
                    ],
                    "inflation_indices": [
                        {
                            "id": _EX_HICP_INDEX,
                            "family_name": hicp_index["body"]["family_name"],
                            "currency": "EUR",
                            "calendar": "TARGET",
                            "day_counter": "Actual365Fixed",
                            "frequency": "Monthly",
                            "availability_lag": hicp_index["body"]["availability_lag"],
                            "observation_lag": hicp_index["body"]["observation_lag"],
                            "interpolated": True,
                            "revised": False,
                            "kind": "ZeroInflation",
                            "fixings": list(hicp_index["body"]["fixings"]),
                        }
                    ],
                },
                "swaps": [
                    {
                        "zero_coupon_inflation_swap": dict(
                            inf["swaps"][0]["zero_coupon_inflation_swap"]
                        )
                    }
                ],
                "include_flows": True,
            },
            lambda tid: {"swapsInflationId": tid, "indexId": "", "curveIds": {}},
            flat=False,
        )
    )
    return rows


def _normalise_index_kind(raw: str | None) -> str:
    """Map the portal's kind spellings onto the DB CHECK list.

    The portal writes ``'Ibor'`` / ``'Overnight'`` / ``'Inflation'``;
    ``app.indices.kind`` CHECKs ``'IBOR' | 'Overnight' | 'Inflation'``
    (found live: ``indices_kind_valid`` violation → opaque 500).
    """

    mapping = {"ibor": "IBOR", "overnight": "Overnight", "inflation": "Inflation"}
    return mapping.get((raw or "").lower(), "IBOR")


def _split(
    obj: dict[str, Any],
    scalars: tuple[str, ...],
    *,
    body_key: str = "body",
    drop: tuple[str, ...] = ("createdAt", "updatedAt"),
) -> dict[str, Any]:
    """Split a portal fixture object into scalar columns + a JSONB body.

    The portal's local ``id`` is preserved as ``body.local_id`` so the
    one-time import can detect already-seeded entities.
    """

    payload: dict[str, Any] = {k: obj[k] for k in scalars if obj.get(k) is not None}
    rest = {
        k: v
        for k, v in obj.items()
        if k not in scalars and k not in drop and k not in {"id", "points"}
    }
    if "id" in obj:
        rest["local_id"] = obj["id"]
    payload[body_key] = rest
    return payload


class Seeder:
    """Posts the real reference entities, skipping names that already exist."""

    def __init__(self, client: httpx.AsyncClient, *, boe_data: bool | None = None) -> None:
        self.client = client
        self.created: list[str] = []
        self.skipped: list[str] = []
        # Bank of England feeds (QUANTRA_BOE_DATA): without them the GBP OIS
        # curve and the SONIA fixings series are not seeded (nothing to read).
        self.boe_data = boe_data_enabled() if boe_data is None else boe_data

    def _needs_boe(self, canonical_id: str | None) -> bool:
        return (
            not self.boe_data
            and bool(canonical_id)
            and str(canonical_id).startswith(BOE_SERIES_PREFIX)
        )

    async def _rows(self, path: str, q: str | None = None) -> list[dict[str, Any]]:
        """One page of ``path`` (priced rows of portal saves included).

        ``q`` narrows a product table on the server (a row name exactly, a row
        id, or a priced row's id, which finds the portal save pointing at it):
        a product table can hold tens of thousands of trades, so a lookup must
        not rely on the first page. Other lists ignore ``q`` and are small.
        """

        params: dict[str, Any] = {"limit": 200, "include_graph_rows": "true"}
        if q:
            params["q"] = q
        resp = await self.client.get(path, params=params)
        resp.raise_for_status()
        return list(resp.json()["items"])

    async def _existing_names(self, path: str) -> set[str]:
        return {item.get("name", "") for item in await self._rows(path)}

    async def _post(self, path: str, payload: dict[str, Any], label: str) -> dict[str, Any] | None:
        # The change reason marks the creation in the audit trail; the nightly
        # roll job registers (and so keeps current) only entities created with
        # it, never copies of them.
        resp = await self.client.post(path, json=payload, headers=SEED_HEADERS)
        if resp.status_code == HTTPStatus.CONFLICT:
            self.skipped.append(label)
            return None
        if resp.status_code != HTTPStatus.CREATED:
            raise RuntimeError(f"{label}: POST {path} -> {resp.status_code}: {resp.text[:300]}")
        self.created.append(label)
        return dict(resp.json())

    async def ensure_fixing_series(self) -> None:
        """Create the definition of each fixings series (``FIXING_SERIES``), if missing."""

        for series in FIXING_SERIES:
            cid = series["canonical_id"]
            if self._needs_boe(cid):
                label = f"series:{cid} (Bank of England data off)"
                if label not in self.skipped:
                    self.skipped.append(label)
                continue
            resp = await self.client.get(f"/v1/market-data/series/{cid}")
            if resp.status_code == HTTPStatus.OK:
                continue
            if resp.status_code != HTTPStatus.NOT_FOUND:
                raise RuntimeError(f"series:{cid}: GET -> {resp.status_code}: {resp.text[:300]}")
            created = await self.client.post(
                "/v1/market-data/series", json=dict(series), headers=SEED_HEADERS
            )
            if created.status_code not in (HTTPStatus.CREATED, HTTPStatus.CONFLICT):
                raise RuntimeError(
                    f"series:{cid}: POST -> {created.status_code}: {created.text[:300]}"
                )
            self.created.append(f"series:{cid}")

    async def _add_fixings_source(self, stored: dict[str, Any], idx: dict[str, Any]) -> None:
        """Point an index an earlier version seeded at its fixings series (once).

        Only ``body.fixings_source`` is added; the rest of the body (manual
        fixings, a user's edits) stays. An index that already names a source
        is left alone.
        """

        body = dict(stored.get("body") or {})
        source = idx.get("fixings_source")
        if source is None or body.get("fixings_source") is not None:
            self.skipped.append(f"index:{stored.get('name')}")
            return
        if self._needs_boe(source.get("quote_id")):
            self.skipped.append(f"index:{stored.get('name')}")
            return
        body["fixings_source"] = source
        resp = await self.client.patch(
            f"/v1/indices/{stored['id']}",
            json={"body": body},
            headers={"X-Change-Reason": FIXINGS_SOURCE_CHANGE_REASON},
        )
        if resp.status_code >= HTTPStatus.BAD_REQUEST:
            raise RuntimeError(
                f"index:{stored.get('name')}: PATCH -> {resp.status_code}: {resp.text[:300]}"
            )
        self.created.append(f"fixings source on index:{stored.get('name')}")

    async def seed_indices(self, indices: list[dict[str, Any]]) -> None:
        # Every fixings series, also before the example indices (which name
        # none): the example books' index rows read ESTR and Euribor 6M ones.
        await self.ensure_fixing_series()
        stored_by_name = {str(r.get("name", "")): r for r in await self._rows("/v1/indices")}
        existing = set(stored_by_name)
        for idx in indices:
            # The backend uniques on (owner, name); the index ``id`` is the
            # unique, stable handle every soft ref (curve helpers, saved
            # products) points at — use it as the name.
            name = idx.get("id") or idx.get("name") or "unnamed-index"
            if name in existing:
                await self._add_fixings_source(stored_by_name[name], idx)
                continue
            entry = idx
            source = idx.get("fixings_source") or {}
            if self._needs_boe(source.get("quote_id")):
                # No BoE data: the index convention without a fixings series.
                entry = {k: v for k, v in idx.items() if k != "fixings_source"}
            payload = _split({**entry, "name": name}, _INDEX_SCALARS)
            payload["kind"] = _normalise_index_kind(entry.get("index_type") or entry.get("type"))
            # Preserve the human family name (e.g. "Euribor") — the unique
            # backend `name` carries the business id ("EURIBOR_6M").
            if idx.get("name") and idx.get("name") != name:
                payload["body"]["source_name"] = idx["name"]
            await self._post("/v1/indices", payload, f"index:{name}")

    async def seed_curves(self) -> None:
        resp = await self.client.get("/v1/curves", params={"limit": 200})
        resp.raise_for_status()
        existing = {str(item.get("name", "")): item for item in resp.json()["items"]}
        # The two data-backed curves that resolve against the daily public
        # feeds (BoE SONIA OIS + US Treasury).
        for curve in (_gbp_ois_demo_curve(), _usd_treasury_demo_curve()):
            name = curve["name"]
            if not self.boe_data and curve["body"].get("local_id") == "md-gbp-boe-ois":
                self.skipped.append(f"curve:{name} (Bank of England data off)")
                continue
            stored = existing.get(name)
            if stored is None:
                await self._post("/v1/curves", dict(curve), f"curve:{name}")
            elif _is_unpriceable_seed(stored, curve):
                await self._upgrade_curve(stored, curve)
            else:
                self.skipped.append(f"curve:{name}")

    async def _upgrade_curve(self, stored: dict[str, Any], curve: dict[str, Any]) -> None:
        """Restate a curve an earlier version seeded with helpers that no longer price.

        Only the points and the description change; the reference date (kept
        current by the roll job) and any other body keys stay. Audited like
        every write (``X-Change-Reason``), so the old version can be restored.
        """

        body = {**dict(stored.get("body") or {}), "description": curve["body"]["description"]}
        resp = await self.client.patch(
            f"/v1/curves/{stored['id']}",
            json={"points": curve["points"], "body": body},
            headers={"X-Change-Reason": UPGRADE_CHANGE_REASON},
        )
        if resp.status_code >= HTTPStatus.BAD_REQUEST:
            raise RuntimeError(
                f"curve:{curve['name']}: PATCH -> {resp.status_code}: {resp.text[:300]}"
            )
        self.created.append(f"upgraded curve:{curve['name']}")

    async def _existing_ids(self, path: str, name: str | None = None) -> dict[str, str]:
        # Product lists hide the priced (save-graph) row of each saved trade
        # unless asked; the example trades ARE such rows, so a re-run must
        # see them. Other lists ignore the parameter. ``name`` searches for
        # that row (a large product table does not fit one page).
        return {item.get("name", ""): str(item.get("id")) for item in await self._rows(path, name)}

    async def _ensure(self, path: str, payload: dict[str, Any], label: str) -> str:
        """POST ``payload`` unless its name exists; return the entity id either way."""

        name = payload["name"]
        existing = await self._existing_ids(path, name)
        if name in existing:
            self.skipped.append(label)
            return existing[name]
        created = await self._post(path, payload, label)
        if created is None:  # raced 409: re-read
            return (await self._existing_ids(path, name))[name]
        return str(created["id"])

    async def seed_examples(self) -> dict[str, str]:
        """Plant the marked example set (idempotent by name). Returns local key -> id."""

        await self.seed_indices(list(_EXAMPLE_INDICES))
        index_ids = await self._existing_ids("/v1/indices")
        ids: dict[str, str] = {"idx_EURIBOR_6M": index_ids["EURIBOR_6M"]}
        ids["idx_hicp"] = await self._ensure(
            "/v1/indices", example_hicp_index(), f"index:{_EX_HICP_INDEX}"
        )
        for key, curve in example_curves().items():
            ids[key] = await self._ensure("/v1/curves", curve, f"curve:{curve['name']}")
        for key, refs, currency in (
            ("cs_eur", (("eur_disc", "discount"), ("eur_fwd", "forward")), "EUR"),
            ("cs_usd", (("usd_disc", "discount"),), "USD"),
        ):
            name = f"{_EX}{currency} curve set"
            ids[key] = await self._ensure(
                "/v1/curve-sets",
                {
                    "name": name,
                    "currency": currency,
                    "body": {
                        "curve_refs": [
                            {"curve_id": ids[curve_key], "role": role} for curve_key, role in refs
                        ],
                        "description": _SYNTHETIC_NOTE,
                        SEED_MARKER_KEY: marker(EXAMPLE_ANCHOR),
                    },
                },
                f"curve_set:{name}",
            )
        surfaces = example_vol_surfaces()
        ids["vol_swaption"] = await self._ensure(
            "/v1/vol-surfaces", surfaces["swaption"], f"vol_surface:{surfaces['swaption']['name']}"
        )
        ids["vol_equity"] = await self._ensure(
            "/v1/vol-surfaces", surfaces["equity"], f"vol_surface:{surfaces['equity']['name']}"
        )
        model_name = f"{_EX}Bachelier (normal vol)"
        ids["model_bachelier"] = await self._ensure(
            "/v1/swaption-models",
            {
                "name": model_name,
                "kind": "Bachelier",
                "payload": {SEED_MARKER_KEY: marker(EXAMPLE_ANCHOR)},
            },
            f"swaption_model:{model_name}",
        )
        credit = example_credit_curve()
        ids["credit"] = await self._ensure(
            "/v1/credit-curves", credit, f"credit_curve:{credit['name']}"
        )
        trades = example_trades(ids)
        for path, name, request in trades:
            ids[f"trade:{name}"] = await self._ensure(
                path, {"name": name, "request": request}, f"trade:{name}"
            )
        await self.seed_portal_rows(ids, trades)
        dated_ids = await self.seed_commodity_examples()
        rolling_ids = await self.seed_rolling_commodity_examples(ids["usd_disc"])
        await self.seed_portfolio_examples(ids, trades, rolling_ids, dated_ids)
        return ids

    async def seed_rolling_commodity_examples(self, usd_discount_id: str) -> dict[str, str]:
        """The rolling commodity market of the example books (idempotent by name).

        A synthetic futures curve and three fixed vs front-month swaps built
        for the examples' date by ``quantra_common.commodity_examples``; the
        ``roll-curve-dates`` job rebuilds them at the shared market-data date
        (registered by their creation reason, ``ROLLING_REASON``). Discounted
        on the example USD SOFR curve. Returns swap name -> id.
        """

        headers = {"X-Change-Reason": commodity_examples.ROLLING_REASON}

        async def ensure(path: str, payload: dict[str, Any], label: str) -> str:
            existing = await self._existing_ids(path, payload["name"])
            if payload["name"] in existing:
                self.skipped.append(label)
                return existing[payload["name"]]
            resp = await self.client.post(path, json=payload, headers=headers)
            if resp.status_code != HTTPStatus.CREATED:
                raise RuntimeError(f"{label}: POST {path} -> {resp.status_code}: {resp.text[:300]}")
            self.created.append(label)
            return str(resp.json()["id"])

        curve = commodity_examples.rolled_curve(EXAMPLE_ANCHOR)
        curve_id = await ensure("/v1/commodity-curves", curve, f"commodity_curve:{curve['name']}")
        swaps: dict[str, str] = {}
        for name, months, price, quantity, receive in commodity_examples.SWAP_RECIPES:
            leg1, leg2 = commodity_examples.swap_legs(
                as_of=EXAMPLE_ANCHOR,
                months=months,
                fixed_price=price,
                quantity=quantity,
                curve_id=curve_id,
                discount_curve_id=usd_discount_id,
                receive_fixed=receive,
            )
            swaps[name] = await ensure(
                "/v1/commodity-swaps",
                {"name": name, "leg1": leg1, "leg2": leg2},
                f"commodity_swap:{name}",
            )
        return swaps

    async def seed_portfolio_examples(
        self,
        ids: dict[str, str],
        trades: list[tuple[str, str, dict[str, Any]]],
        commodity_ids: dict[str, str],
        dated_commodity_ids: dict[str, str] | None = None,
    ) -> None:
        """The example book tree, its positions and one market snapshot (idempotent).

        ``Example · Rates desk`` (EUR) holds ``Example · EUR`` (the example
        trades, one per product) and ``Example · Commodities`` (USD, the
        rolling commodity swaps: the engine's dated commodity examples price at
        2026-11-13 only, so they stay out of the books). ``Example · EOD <date>`` pins every market
        object at its current version, dated the example curves' reference date
        (later date rolls do not change it: that is the point of a snapshot).
        """

        desk = await self._ensure_book(f"{_EX}Rates desk", "EUR", None)
        eur = await self._ensure_book(f"{_EX}EUR", "EUR", desk)
        commodities = await self._ensure_book(f"{_EX}Commodities", "USD", desk)
        refs: list[tuple[str, str]] = []
        for path, name, _request in trades:
            if path in _PRODUCT_KIND_BY_PATH:
                record = await self._trade_record_id(path, ids[f"trade:{name}"])
                refs.append((_PRODUCT_KIND_BY_PATH[path], record))
        await self._ensure_positions(eur, refs)
        await self._ensure_positions(
            commodities,
            [("commodity_swaps", tid) for _name, tid in sorted(commodity_ids.items())],
        )
        # Before 0.13.0 this book held the engine's dated commodity examples,
        # which price at 2026-11-13 only: their positions are removed (the
        # swaps themselves stay, outside the books).
        await self._remove_positions(
            commodities,
            {("commodity_swaps", tid) for tid in (dated_commodity_ids or {}).values()},
        )
        await self._ensure_example_snapshot(ids["eur_disc"])

    async def _trade_record_id(self, path: str, trade_id: str) -> str:
        """The trade's RECORD row: the one the product list and History show.

        A portal save is a wrapper row (listed) pointing at the priced row
        (``request.appId``, hidden from the list); positions reference the
        wrapper. A trade without a wrapper is its own record.
        """

        # q = a priced row's id finds the portal save pointing at it.
        for item in await self._rows(path, trade_id):
            request = item.get("request") or {}
            if request.get("__wrapper__") is True and str(request.get("appId")) == trade_id:
                return str(item["id"])
        return trade_id

    async def _ensure_book(self, name: str, currency: str, parent: str | None) -> str:
        existing = await self._existing_ids("/v1/books")
        if name in existing:
            self.skipped.append(f"book:{name}")
            return existing[name]
        resp = await self.client.post(
            "/v1/books",
            json={
                "name": name,
                "currency": currency,
                "parent_book_id": parent,
                "description": _SYNTHETIC_NOTE,
            },
            headers=PORTFOLIO_HEADERS,
        )
        if resp.status_code != HTTPStatus.CREATED:
            raise RuntimeError(
                f"book:{name}: POST /v1/books -> {resp.status_code}: {resp.text[:300]}"
            )
        self.created.append(f"book:{name}")
        return str(resp.json()["id"])

    async def _ensure_positions(self, book_id: str, refs: list[tuple[str, str]]) -> None:
        resp = await self.client.get(f"/v1/books/{book_id}/positions", params={"limit": 1000})
        resp.raise_for_status()
        held = {(p["product_kind"], p["trade_id"]) for p in resp.json()["items"]}
        new = [ref for ref in dict.fromkeys(refs) if ref not in held]
        if not new:
            self.skipped.append(f"positions:{book_id}")
            return
        resp = await self.client.post(
            f"/v1/books/{book_id}/positions",
            json={"positions": [{"product_kind": k, "trade_id": t} for k, t in new]},
            headers=PORTFOLIO_HEADERS,
        )
        if resp.status_code != HTTPStatus.CREATED:
            raise RuntimeError(f"positions:{book_id}: {resp.status_code}: {resp.text[:300]}")
        self.created.append(f"positions:{book_id} (+{len(new)})")

    async def _remove_positions(self, book_id: str, refs: set[tuple[str, str]]) -> None:
        """Soft-delete the positions of ``book_id`` that hold one of ``refs`` (idempotent)."""

        if not refs:
            return
        resp = await self.client.get(f"/v1/books/{book_id}/positions", params={"limit": 1000})
        resp.raise_for_status()
        gone = [
            str(p["id"])
            for p in resp.json()["items"]
            if (p["product_kind"], str(p["trade_id"])) in refs
        ]
        for position_id in gone:
            resp = await self.client.delete(
                f"/v1/positions/{position_id}",
                headers={"X-Change-Reason": "dated example removed from the example book"},
            )
            if resp.status_code not in (HTTPStatus.NO_CONTENT, HTTPStatus.NOT_FOUND):
                raise RuntimeError(
                    f"positions:{book_id}: DELETE -> {resp.status_code}: {resp.text[:300]}"
                )
        if gone:
            self.created.append(f"positions:{book_id} (-{len(gone)} dated commodity examples)")

    async def _ensure_example_snapshot(self, curve_id: str) -> None:
        resp = await self.client.get("/v1/market-snapshots", params={"limit": 200})
        resp.raise_for_status()
        if any(str(i.get("name", "")).startswith(f"{_EX}EOD ") for i in resp.json()["items"]):
            self.skipped.append("market_snapshot:example")
            return
        curve = await self.client.get(f"/v1/curves/{curve_id}")
        curve.raise_for_status()
        as_of = str(curve.json()["reference_date"])[:10]
        name = f"{_EX}EOD {as_of}"
        resp = await self.client.post(
            "/v1/market-snapshots",
            json={"name": name, "as_of": as_of, "scope": "all", "note": _SYNTHETIC_NOTE},
            headers=PORTFOLIO_HEADERS,
        )
        if resp.status_code == HTTPStatus.CONFLICT:
            self.skipped.append(f"market_snapshot:{name}")
            return
        if resp.status_code != HTTPStatus.CREATED:
            raise RuntimeError(f"market_snapshot:{name}: {resp.status_code}: {resp.text[:300]}")
        self.created.append(f"market_snapshot:{name}")

    async def seed_commodity_examples(self) -> dict[str, str]:
        """The commodity examples (idempotent by name). NOT rolled.

        Synthetic data from the engine's commodity examples: two USD discount
        curves (discount factors), ten commodity curves (fully quoted, with
        gaps, months + quarter average quotes, the fragile rounded strip, gas-style
        months + quarters + a calendar year, three SYN_BAS basis curves on the
        SYN_CL curve, seeded after it, a calendar-month average contract and a
        contract built from monthly averages), five spot prices (forward points,
        built from monthly average quotes, own holidays, a base and a basis spot)
        and twelve swaps (engine .4: common pricing, one price per period).
        Their content carries explicit dates (months, last trading dates,
        fixings, holidays of 2026-11), so they carry no roll marker and price
        at their own date, 2026-11-13, only.
        """

        data = json.loads(
            resources.files("quantra_orchestrator.commodities")
            .joinpath("examples.json")
            .read_text(encoding="utf-8")
        )
        ids: dict[str, str] = {}

        def _refs(value: Any) -> Any:  # noqa: ANN401 -- JSON
            if isinstance(value, dict):
                return {k: _refs(v) for k, v in value.items()}
            if isinstance(value, list):
                return [_refs(v) for v in value]
            if isinstance(value, str) and value.startswith("@"):
                return ids[value[1:]]
            return value

        async def ensure(path: str, payload: dict[str, Any], label: str) -> str:
            existing = await self._existing_ids(path, payload["name"])
            if payload["name"] in existing:
                self.skipped.append(label)
                return existing[payload["name"]]
            resp = await self.client.post(path, json=payload, headers=COMMODITY_EXAMPLE_HEADERS)
            if resp.status_code != HTTPStatus.CREATED:
                raise RuntimeError(f"{label}: POST {path} -> {resp.status_code}: {resp.text[:300]}")
            self.created.append(label)
            return str(resp.json()["id"])

        values = await self.seed_commodity_series(data.get("market_data_series") or {})
        for key, curve in data["discount_curves"].items():
            ids[key] = await ensure("/v1/curves", curve, f"curve:{curve['name']}")
        for key, curve in data["commodity_curves"].items():
            label = f"commodity_curve:{curve['name']}"
            ids[key] = await ensure("/v1/commodity-curves", _refs(curve), label)
            if label in self.skipped:
                await self._link_commodity_curve(ids[key], _refs(curve), values, label)
        for key, spot in data["spot_prices"].items():
            ids[key] = await ensure(
                "/v1/commodity-spot-prices", _refs(spot), f"commodity_spot_price:{spot['name']}"
            )
        for swap in data["swaps"]:
            ids[swap["name"]] = await ensure(
                "/v1/commodity-swaps", _refs(swap), f"commodity_swap:{swap['name']}"
            )
        return ids

    async def seed_commodity_series(self, spec: dict[str, Any]) -> dict[str, float]:
        """The market-data series the linked commodity examples read (idempotent).

        One series per contract month / average-quote period (naming rule in
        ``docs/commodities.md``), created with ``POST /v1/market-data/series``;
        the value for the examples' date is imported (``POST
        /v1/market-data/import``, labelled ``synthetic``) only for a series this
        run created, so a value the user changed in the Quote Book is never
        written back. Returns canonical id -> seeded value.
        """

        values: dict[str, float] = {}
        new: list[dict[str, Any]] = []
        for item in spec.get("series") or []:
            cid = str(item["canonical_id"])
            values[cid] = float(item["value"])
            currency, asset, contract, instrument, period, field = cid.split(".")
            resp = await self.client.post(
                "/v1/market-data/series",
                json={
                    "canonical_id": cid,
                    "asset_class": spec.get("asset_class", asset),
                    "currency": currency,
                    "family": contract,
                    "instrument": instrument,
                    "tenor": period,
                    "field": field,
                    "frequency": "daily",
                    "units": spec.get("units", "price"),
                    "description": item.get("description"),
                },
                headers=COMMODITY_EXAMPLE_HEADERS,
            )
            label = f"market_data_series:{cid}"
            if resp.status_code == HTTPStatus.CONFLICT:
                self.skipped.append(label)
                continue
            if resp.status_code != HTTPStatus.CREATED:
                raise RuntimeError(f"{label}: POST -> {resp.status_code}: {resp.text[:300]}")
            self.created.append(label)
            new.append(
                {
                    "canonical_id": cid,
                    "as_of": spec["as_of"],
                    "value": values[cid],
                    "source": spec.get("source_label", "synthetic"),
                }
            )
        if new:
            resp = await self.client.post("/v1/market-data/import", json={"quotes": new})
            report = resp.json() if resp.status_code == HTTPStatus.OK else {}
            if resp.status_code != HTTPStatus.OK or report.get("errors"):
                raise RuntimeError(
                    f"market-data import of {len(new)} example value(s) -> "
                    f"{resp.status_code}: {resp.text[:300]}"
                )
            self.created.append(f"market_data_values:{len(new)}@{spec['as_of']}")
        return values

    async def _link_commodity_curve(
        self, curve_id: str, seeded: dict[str, Any], values: dict[str, float], label: str
    ) -> None:
        """Move an existing example curve to the links of this seed version.

        A row the seed now links is switched to its series only while it still
        holds, typed, exactly the series value (the user has not edited it);
        everything else in the stored curve is kept as it is. One audited PATCH
        (a new version in its history, restorable). Never deletes.
        """

        resp = await self.client.get(f"/v1/commodity-curves/{curve_id}")
        if resp.status_code != HTTPStatus.OK:
            return
        stored = resp.json()
        contract = dict(stored.get("contract") or {})
        months = [dict(m) for m in contract.get("months") or []]
        quotes = [dict(q) for q in stored.get("average_quotes") or []]
        seeded_months = list((seeded.get("contract") or {}).get("months") or [])
        seeded_quotes = list(seeded.get("average_quotes") or [])
        changed = False
        for rows, seeded_rows in ((months, seeded_months), (quotes, seeded_quotes)):
            if len(rows) != len(seeded_rows):
                return  # rows added / removed by the user: leave the curve alone
            for row, want in zip(rows, seeded_rows, strict=True):
                cid = want.get("quote_id")
                if cid is None or row.get("quote_id") == cid:
                    continue
                if row.get("quote_id") is not None or row.get("price") != values.get(cid):
                    continue  # edited by the user: keep the typed value
                row.pop("price", None)
                row["quote_id"] = cid
                changed = True
        if not changed:
            return
        patch = await self.client.patch(
            f"/v1/commodity-curves/{curve_id}",
            json={"contract": {**contract, "months": months}, "average_quotes": quotes},
            headers={"X-Change-Reason": COMMODITY_LINK_CHANGE_REASON},
        )
        if patch.status_code >= HTTPStatus.BAD_REQUEST:
            raise RuntimeError(f"{label}: PATCH -> {patch.status_code}: {patch.text[:300]}")
        self.created.append(f"linked {label}")

    async def seed_portal_rows(
        self, ids: dict[str, str], trades: list[tuple[str, str, dict[str, Any]]]
    ) -> None:
        """One portal "Save" row per example trade (idempotent by its local id).

        Written at the trade's CURRENT anchor: when the trade already exists and
        was rolled (a seed re-run after a roll), the row is rolled to the same
        date before it is posted, so trade and form never disagree.
        """

        for path, row in example_portal_rows(ids, trades):
            label = f"portal_row:{row['name']}"
            if any(i.get("name") == row["name"] for i in await self._rows(path, row["name"])):
                self.skipped.append(label)
                continue
            request = row["request"]
            trade = next(
                (
                    i
                    for i in await self._rows(path, request["appId"])
                    if str(i.get("id")) == request["appId"]
                ),
                None,
            )
            trade_anchor = read_marker((trade or {}).get("request"))
            if trade_anchor is not None and trade_anchor != EXAMPLE_ANCHOR:
                request = roll_json(request, EXAMPLE_ANCHOR, trade_anchor)
            await self._post(path, {"name": row["name"], "request": request}, label)

    async def adopt(self, specs: list[str]) -> None:
        """Mark existing entities as seeded examples so the roll moves them.

        ``spec`` = ``<table>:<name>[@YYYY-MM-DD]``. The anchor defaults to the
        entity's own date (a curve's ``reference_date``, a vol surface's
        ``base.reference_date``); a trade needs it stated (its pricing date).
        A trade without ``@date`` takes the As-Of its portal Save row was saved
        at (``pricing.as_of_date``; the bond forms do not keep one). Every row
        with that name is marked; for a product, the portal "Save" rows
        pointing at it (``request.appId``) are marked too, so the form a
        visitor opens rolls with the trade. One audited PATCH per row
        (restorable from its history).
        """

        for spec in specs:
            table, _, rest = spec.partition(":")
            name, _, anchor_raw = rest.partition("@")
            if table not in MARKER_COLUMNS or not name:
                raise SystemExit(
                    f"--adopt {spec!r}: expected <table>:<name>[@date], "
                    f"table in {sorted(MARKER_COLUMNS)}"
                )
            path = _TABLE_PATHS[table]
            column = MARKER_COLUMNS[table]
            items = await self._rows(path, name)
            match = [i for i in items if i.get("name") == name]
            if not match:
                raise SystemExit(f"--adopt {spec!r}: no {table} named {name!r}")
            ids = {str(i["id"]) for i in match}
            for trade_id in sorted(ids):
                # The portal saves pointing at it (a priced row's id finds them).
                items.extend(await self._rows(path, trade_id))
            items = list({str(i["id"]): i for i in items}.values())
            wrappers = [
                i
                for i in items
                if isinstance(i.get(column), dict)
                and i[column].get("__wrapper__") is True
                and str(i[column].get("appId")) in ids
                and str(i["id"]) not in ids
            ]
            first = match[0]
            container0 = first.get(column) or {}
            base = container0.get("base") if isinstance(container0, dict) else None
            anchor_text = (
                anchor_raw
                or first.get("reference_date")
                or (base.get("reference_date") if isinstance(base, dict) else None)
                or _save_row_as_of(wrappers)
            )
            if not anchor_text:
                raise SystemExit(f"--adopt {spec!r}: no own date; state it as {spec}@YYYY-MM-DD")
            anchor = date.fromisoformat(str(anchor_text)[:10])
            for item in [*match, *wrappers]:
                await self._mark(table, item, anchor, spec)
            if column == "request":
                for item in match:
                    await self._adopt_trade_market(item, spec)

    async def _mark(self, table: str, item: dict[str, Any], anchor: date, spec: str) -> None:
        path = _TABLE_PATHS[table]
        column = MARKER_COLUMNS[table]
        container = dict(item.get(column) or {})
        container[SEED_MARKER_KEY] = marker(anchor)
        patch = await self.client.patch(
            f"{path}/{item['id']}",
            json={column: container},
            headers={"X-Change-Reason": ADOPT_CHANGE_REASON},
        )
        if patch.status_code >= HTTPStatus.BAD_REQUEST:
            raise RuntimeError(f"adopt {spec}: PATCH -> {patch.status_code}: {patch.text[:300]}")
        self.created.append(f"adopted {table}:{item.get('name')}@{anchor.isoformat()}")

    async def _adopt_trade_market(self, trade: dict[str, Any], spec: str) -> None:
        """Adopt the curves / vol surface an adopted trade prices on.

        The by-reference price loads the trade's ``pricing`` refs: a curve set
        (its curves), single curve ids, a curve list, a vol surface. Each one
        not already marked is marked at its OWN date (a curve's
        ``reference_date``, a surface's ``base.reference_date``), so the roll
        lands it on the same business day as the trade. Indices, credit curves
        and models carry no own date and are left alone.
        """

        pricing = (trade.get("request") or {}).get("pricing") or {}
        curve_ids: list[str] = []
        set_id = pricing.get("curve_set_id")
        if isinstance(set_id, str) and set_id:
            resp = await self.client.get(f"/v1/curve-sets/{set_id}")
            if resp.status_code == HTTPStatus.OK:
                refs = (resp.json().get("body") or {}).get("curve_refs") or []
                curve_ids += [str(r.get("curve_id")) for r in refs if r.get("curve_id")]
        for key in ("discount_curve_id", "forwarding_curve_id", "projection_curve_id"):
            if isinstance(pricing.get(key), str) and pricing[key]:
                curve_ids.append(pricing[key])
        for ref in pricing.get("curves") or []:
            if isinstance(ref, dict) and ref.get("curve_id"):
                curve_ids.append(str(ref["curve_id"]))
        targets: list[tuple[str, str]] = [("curves", cid) for cid in dict.fromkeys(curve_ids)]
        vol_id = pricing.get("vol_surface_id")
        if isinstance(vol_id, str) and vol_id:
            targets.append(("vol_surfaces", vol_id))
        for table, entity_id in targets:
            resp = await self.client.get(f"{_TABLE_PATHS[table]}/{entity_id}")
            if resp.status_code != HTTPStatus.OK:
                continue
            item = dict(resp.json())
            container = item.get(MARKER_COLUMNS[table]) or {}
            if read_marker(container) is not None:
                continue  # already rolling
            base = container.get("base") if isinstance(container, dict) else None
            own = item.get("reference_date") or (
                base.get("reference_date") if isinstance(base, dict) else None
            )
            if not own:
                continue
            await self._mark(table, item, date.fromisoformat(str(own)[:10]), spec)


def _save_row_as_of(rows: list[dict[str, Any]]) -> str | None:
    """The pricing date a trade was saved at, from its portal Save row(s).

    The swap / swaption / CDS / equity / inflation pages keep the As-Of in the
    form (``request.request.pricing.as_of_date``); the bond pages do not, so a
    bond still needs ``@date``. Several rows disagreeing -> ``None`` (state it).
    """

    dates = set()
    for row in rows:
        form = (row.get("request") or {}).get("request")
        pricing = form.get("pricing") if isinstance(form, dict) else None
        as_of = pricing.get("as_of_date") if isinstance(pricing, dict) else None
        if isinstance(as_of, str) and as_of:
            dates.add(as_of[:10])
    return dates.pop() if len(dates) == 1 else None


_TABLE_PATHS: dict[str, str] = {
    "curves": "/v1/curves",
    "curve_sets": "/v1/curve-sets",
    "credit_curves": "/v1/credit-curves",
    "indices": "/v1/indices",
    "vol_surfaces": "/v1/vol-surfaces",
    "swaption_models": "/v1/swaption-models",
    "swaps_ir": "/v1/swaps/ir",
    "swaps_inflation": "/v1/swaps/inflation",
    "swaptions": "/v1/swaptions",
    "bonds_fixed": "/v1/bonds/fixed",
    "bonds_floating": "/v1/bonds/floating",
    "cds": "/v1/cds",
    "equity_options": "/v1/equity-options",
    "fx_forwards": "/v1/fx-forwards",
}


def _parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Seed the Quantra reference entities.")
    parser.add_argument(
        "--examples",
        action="store_true",
        default=os.environ.get("QUANTRA_SEED_EXAMPLES", "").strip().lower() in {"1", "true", "yes"},
        help=(
            "Also plant the marked demo example set (inline synthetic rates, one trade "
            "per product) that roll-curve-dates keeps on the latest business day. "
            "Default from QUANTRA_SEED_EXAMPLES."
        ),
    )
    parser.add_argument(
        "--adopt",
        action="append",
        default=[],
        metavar="TABLE:NAME[@DATE]",
        help="Mark an EXISTING entity as a rolling demo example (repeatable).",
    )
    return parser.parse_args(argv)


async def main(argv: list[str] | None = None) -> int:
    args = _parse_args(argv)
    base_url = os.environ.get("QUANTRA_ORCH_URL", "http://localhost:8080")
    headers: dict[str, str] = {}
    api_key = os.environ.get("QUANTRA_SEED_API_KEY")
    if api_key:
        headers["X-API-Key"] = api_key

    async with httpx.AsyncClient(base_url=base_url, headers=headers, timeout=30.0) as client:
        # Make sure the caller's app.users row exists first — every entity
        # table FKs owner_uid -> app.users.uid (finding).
        prov = await client.post("/auth/provision")
        prov.raise_for_status()
        print(f"Provisioned user: {prov.json()['uid']}")

        seeder = Seeder(client)
        # The overnight index conventions the real curves price against, then
        # the two real MD-backed curves.
        await seeder.seed_indices(list(_REAL_INDICES))
        await seeder.seed_curves()
        if args.examples:
            await seeder.seed_examples()
        if args.adopt:
            await seeder.adopt(list(args.adopt))

    owner = "API-key user" if api_key else "dev-user (DEV_AUTH_BYPASS)"
    real = "GBP OIS + USD Treasury" if seeder.boe_data else "USD Treasury; BoE data off"
    mode = f"real data ({real}) + demo examples" if args.examples else f"real data only ({real})"
    print(f"Seeded via {base_url} as {owner} — mode: {mode}")
    print(f"  created ({len(seeder.created)}): {', '.join(seeder.created) or '-'}")
    print(f"  skipped ({len(seeder.skipped)}): {', '.join(seeder.skipped) or '-'}")
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
