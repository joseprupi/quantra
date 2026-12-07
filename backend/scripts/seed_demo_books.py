"""Seed large, realistic example books (opt-in): a rates desk and a multi-asset desk.

``QUANTRA_SEED_DEMO_BOOKS`` (or ``--size``) chooses what to seed (default: off):

* ``small``: ``Example · Multi-asset desk``, 1,000 trades: 350 IR swaps, 150
  bonds, 100 CDS, 100 swaptions, 100 FX forwards, 50 inflation swaps, 100
  equity options, 50 commodity swaps;
* ``large``: the above plus, under ``Example · Rates desk`` (the book the
  example seed creates), ``Example · EUR swaps`` (12,000 IRS vs Euribor 6M +
  3,000 vs ESTR), ``Example · USD swaps`` (8,000 vs SOFR), ``Example ·
  Swaptions`` (1,500 European + 500 Bermudan on Hull-White) and ``Example ·
  Bonds`` (2,000 fixed + 500 floating): 28,500 trades.

It needs the example market data (``QUANTRA_SEED_EXAMPLES=1``, run after
``seed_reference_entities.py``) and prices on it: every trade is written
against the example curves, indices, surfaces and models, at the example
curves' date (``as_of``). Trades are realistic in shape: trade ids such as
``IRS-2025-000123``, external ids, thirty fictional counterparties, trade
dates over the three years before ``as_of`` (start two business days later),
tenors 1-30 years (2, 5 and 10 years most frequent), notionals of 1 to 500
million in round amounts, fixed rates within 150 bp of the example curve's
par rate, payer and receiver half each. Trades already matured at ``as_of``
are drawn again. All numbers are synthetic, like the examples.

What the book needs besides the examples, created here and named ``Example ·
...``: three indices with the fixings a seasoned trade reads (ESTR, Euribor 6M,
SOFR): copies of the example indices that read their fixings from market-data
series (``fixings_source``, ``BOOK_FIXINGS_SERIES``; the example indices
themselves carry none), plus manual fixings only where the series has no
value (flat synthetic values at the example curve's short rate before its first
value, all of the last 13 months when it is empty, e.g. no FRED key; the
previous published value on a day the index calendar fixes and the publisher
did not), an EUR/USD FX spot (synthetic rate), a Hull-White
lattice model (explicit synthetic parameters) and, after the trades, the market
snapshot ``Example · Books EOD <as_of>`` (every market object pinned), so the
book prices the same way after the examples roll to a later date. Inflation
swaps start one week after ``as_of`` (no CPI history is seeded) and commodity
swaps copy the rolling commodity example swaps (``quantra_common.commodity_examples``:
a synthetic contract that roll-curve-dates rebuilds at the examples' date, the
swaps' monthly periods start the month after it).

Products the portal edits are written the way its save flow writes them: a
trade record (``request.__wrapper__``, the form the editor opens, ``appId``)
and the priced row it points at; positions hold the record. FX forwards and
commodity swaps (no portal save flow) are single rows.

Writes go through the repository (``CrudRepository.bulk_insert_in``): one
transaction per 1,000 trades with their positions and audit versions, not one
HTTP call per trade. Market objects and books are created over HTTP (the API
rules apply). Idempotent: a book that exists is skipped with its trades.

FX forwards, inflation swaps and fixed bonds roll with the examples
(``quantra_common.demo_examples.BOOK_ROLLING_TABLES``: roll marker + creation
reason ``BOOK_ROLLING_REASON``), so the books still value at later dates. A
book written by an older seed (a seeded position of a rolling kind whose trade
lacks the rolling reason) is rebuilt in place: the positions and trades this
seed created there are soft-deleted (never an example, never a trade another
live position holds) and the current trades are written (:func:`stale_books`,
:func:`retire_seeded_positions`).

Environment: ``QUANTRA_ORCH_URL`` (default ``http://localhost:8080``),
``POSTGRES_DSN_APP_RW`` (the ``app_rw`` DSN), ``QUANTRA_SEED_DEMO_BOOKS``,
``QUANTRA_MD_URL`` (the market-data service, default ``http://market_data:8082``).

    QUANTRA_SEED_DEMO_BOOKS=large uv run python scripts/seed_demo_books.py
    uv run python scripts/seed_demo_books.py --size small --verify 200
"""

from __future__ import annotations

import argparse
import asyncio
import itertools
import os
import random
import sys
import time
import uuid
from collections import Counter
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import UTC, date, datetime, timedelta
from http import HTTPStatus
from typing import Any, Final

import httpx
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncEngine, create_async_engine

from quantra_common import commodity_examples
from quantra_common.demo_examples import (
    BOOK_ROLLING_REASON,
    BOOK_ROLLING_TABLES,
    SEED_MARKER_KEY,
    marker,
)
from quantra_orchestrator.data.repository import CrudRepository
from quantra_orchestrator.data.specs import POSITIONS_SPEC
from quantra_orchestrator.portfolio.kinds import PRODUCT_KINDS

EX: Final[str] = "Example · "
SEED: Final[int] = 20261120
CHUNK: Final[int] = 1000
REASON: Final[str] = "seeded example book"
#: Change reason of the trades, positions and snapshot a rebuild removes.
REBUILD_REASON: Final[str] = "example book rebuilt by a newer seed"
SYNTHETIC: Final[str] = "Synthetic demo data (not market quotes)."

COUNTERPARTIES: Final[tuple[str, ...]] = (
    "Altamira Capital",
    "Bellweather Bank",
    "Calder & Finch",
    "Dovecote Securities",
    "Eastmere Asset Management",
    "Fenwick Re",
    "Glenrock Partners",
    "Harrowgate Bank",
    "Ironbridge Pension Fund",
    "Juniper Life",
    "Kestrel Markets",
    "Lindqvist Bank",
    "Marlow Investment Trust",
    "Northgate Treasury",
    "Oakhaven Insurance",
    "Pemberton Credit",
    "Quillon Capital",
    "Ravensworth Bank",
    "Silverlake Municipal",
    "Thornbury Securities",
    "Ulster Mutual",
    "Valemont Bank",
    "Westbrook Utilities",
    "Yarrow Holdings",
    "Zephyr Shipping",
    "Ashdown Energy",
    "Brightwater Housing",
    "Coldstream Airlines",
    "Durrant Steel",
    "Elmswood University Endowment",
)

# Tenor (years) -> weight: the market's 2y / 5y / 10y most traded.
TENORS: Final[dict[int, int]] = {
    1: 6, 2: 14, 3: 8, 4: 4, 5: 18, 6: 3, 7: 8, 8: 3, 10: 16, 12: 3, 15: 6, 20: 5, 25: 2, 30: 4,
}  # fmt: skip
NOTIONALS_M: Final[dict[int, int]] = {
    1: 6, 2: 6, 5: 12, 10: 18, 15: 6, 20: 10, 25: 8, 30: 4, 40: 3, 50: 8,
    75: 3, 100: 6, 150: 3, 200: 3, 250: 2, 300: 1, 400: 1, 500: 1,
}  # fmt: skip

# What each size seeds: (book key, parent key or None, book name, currency).
BOOKS: Final[dict[str, tuple[str | None, str, str]]] = {
    "eur_swaps": ("rates", f"{EX}EUR swaps", "EUR"),
    "usd_swaps": ("rates", f"{EX}USD swaps", "USD"),
    "swaptions": ("rates", f"{EX}Swaptions", "EUR"),
    "bonds": ("rates", f"{EX}Bonds", "EUR"),
    "multi": (None, f"{EX}Multi-asset desk", "USD"),
}
RATES_DESK: Final[str] = f"{EX}Rates desk"

# (book, maker, count) per size; makers are named in TradeFactory.
PLAN_LARGE: Final[tuple[tuple[str, str, int], ...]] = (
    ("eur_swaps", "irs_euribor", 12_000),
    ("eur_swaps", "ois_estr", 3_000),
    ("usd_swaps", "ois_sofr", 8_000),
    ("swaptions", "swaption", 1_500),
    ("swaptions", "bermudan", 500),
    ("bonds", "bond_fixed", 2_000),
    ("bonds", "frn", 500),
)
PLAN_SMALL: Final[tuple[tuple[str, str, int], ...]] = (
    ("multi", "irs_euribor", 150),
    ("multi", "ois_estr", 100),
    ("multi", "ois_sofr", 100),
    ("multi", "bond_fixed", 100),
    ("multi", "frn", 50),
    ("multi", "cds", 100),
    ("multi", "swaption", 100),
    ("multi", "fx_forward", 100),
    ("multi", "inflation", 50),
    ("multi", "equity_option", 100),
    ("multi", "commodity", 50),
)

# Maker -> (product kind, trade-ref prefix).
MAKERS: Final[dict[str, tuple[str, str]]] = {
    "irs_euribor": ("swaps_ir", "IRS"),
    "ois_estr": ("swaps_ir", "OIS"),
    "ois_sofr": ("swaps_ir", "OIS"),
    "swaption": ("swaptions", "SWO"),
    "bermudan": ("swaptions", "BSW"),
    "bond_fixed": ("bonds_fixed", "BND"),
    "frn": ("bonds_floating", "FRN"),
    "cds": ("cds", "CDS"),
    "fx_forward": ("fx_forwards", "FXF"),
    "inflation": ("swaps_inflation", "INF"),
    "equity_option": ("equity_options", "EQO"),
    "commodity": ("commodity_swaps", "COM"),
}

# Product kind -> (price route, id field) for --verify.
PRICE_ROUTES: Final[dict[str, tuple[str, str]]] = {
    "swaps_ir": ("/v1/price/swap/ir", "swap_id"),
    "swaptions": ("/v1/price/swaption", "swaption_id"),
    "bonds_fixed": ("/v1/price/bonds/fixed", "bond_id"),
    "bonds_floating": ("/v1/price/bonds/floating", "bond_id"),
    "cds": ("/v1/price/cds", "cds_id"),
    "equity_options": ("/v1/price/equity-option", "equity_option_id"),
    "swaps_inflation": ("/v1/price/swaps/inflation", "swap_id"),
    "fx_forwards": ("/v1/price/fx-forward", "fx_forward_id"),
    "commodity_swaps": ("/v1/price/swap/commodity", "commodity_swap_id"),
}


def add_months(d: date, months: int) -> date:
    total = d.year * 12 + d.month - 1 + months
    year, month0 = divmod(total, 12)
    for day in (d.day, 30, 29, 28):
        try:
            return date(year, month0 + 1, min(day, d.day))
        except ValueError:
            continue
    return date(year, month0 + 1, 28)


def add_weekdays(d: date, n: int) -> date:
    step = 1 if n >= 0 else -1
    left = abs(n)
    while left:
        d += timedelta(days=step)
        if d.weekday() < 5:  # noqa: PLR2004 -- Mon..Fri
            left -= 1
    return d


def weighted(rng: random.Random, table: dict[int, int]) -> int:
    return rng.choices(list(table), weights=list(table.values()))[0]


# ---------------------------------------------------------------------------
# Market context (looked up over HTTP)
# ---------------------------------------------------------------------------


@dataclass(slots=True)
class Market:
    as_of: date
    ids: dict[str, str]
    # Par-rate pillars (years, rate) read off the example curves.
    par: dict[str, list[tuple[float, float]]]
    short_rates: dict[str, float]
    names: dict[str, str] = field(default_factory=dict)
    # Index row id -> market id (the id the portal forms hold).
    index_market: dict[str, str] = field(default_factory=dict)
    commodity_swaps: list[dict[str, Any]] = field(default_factory=list)

    def par_rate(self, curve: str, years: float) -> float:
        pillars = self.par[curve]
        if years <= pillars[0][0]:
            return pillars[0][1]
        for (t0, r0), (t1, r1) in itertools.pairwise(pillars):
            if years <= t1:
                return r0 + (r1 - r0) * (years - t0) / (t1 - t0)
        return pillars[-1][1]


def _tenor_years(point: dict[str, Any]) -> float | None:
    n = point.get("tenor_number")
    unit = point.get("tenor_time_unit")
    if not isinstance(n, int | float):
        return None
    return {"Days": 1 / 365, "Weeks": 7 / 365, "Months": 1 / 12, "Years": 1.0}.get(
        str(unit), 0.0
    ) * float(n)


def _pillars(curve: dict[str, Any], kinds: tuple[str, ...]) -> list[tuple[float, float]]:
    out: list[tuple[float, float]] = []
    for entry in curve.get("points") or []:
        if entry.get("point_type") not in kinds:
            continue
        point = entry.get("point") or {}
        years = _tenor_years(point)
        rate = point.get("rate")
        if years and isinstance(rate, int | float):
            out.append((years, float(rate)))
    return sorted(out)


def _short_rate(curve: dict[str, Any]) -> float:
    for entry in curve.get("points") or []:
        if entry.get("point_type") == "DepositHelper":
            return float(entry["point"]["rate"])
    msg = f"curve {curve.get('name')!r} has no deposit pillar"
    raise RuntimeError(msg)


class Api:
    def __init__(self, client: httpx.AsyncClient) -> None:
        self.client = client

    async def by_name(self, path: str) -> dict[str, dict[str, Any]]:
        out: dict[str, dict[str, Any]] = {}
        offset = 0
        while True:
            resp = await self.client.get(path, params={"limit": 200, "offset": offset})
            resp.raise_for_status()
            body = resp.json()
            for item in body["items"]:
                out[str(item["name"])] = item
            if not body["page"]["has_more"]:
                return out
            offset += 200

    async def create(self, path: str, payload: dict[str, Any]) -> dict[str, Any]:
        resp = await self.client.post(path, json=payload, headers={"X-Change-Reason": REASON})
        if resp.status_code != httpx.codes.CREATED:
            msg = f"POST {path} -> {resp.status_code}: {resp.text[:400]}"
            raise RuntimeError(msg)
        return dict(resp.json())

    async def ensure(self, path: str, payload: dict[str, Any]) -> str:
        existing = await self.by_name(path)
        if payload["name"] in existing:
            return str(existing[payload["name"]]["id"])
        return str((await self.create(path, payload))["id"])


def _need(table: dict[str, dict[str, Any]], name: str, what: str) -> dict[str, Any]:
    if name not in table:
        msg = (
            f"{what} {name!r} not found: seed the examples first "
            "(QUANTRA_SEED_EXAMPLES=1 scripts/seed_reference_entities.py)."
        )
        raise RuntimeError(msg)
    return table[name]


def _index(indices: dict[str, dict[str, Any]], market_id: str) -> dict[str, Any]:
    if market_id in indices:
        return indices[market_id]
    for name, item in indices.items():
        body = item.get("body") or {}
        if not name.startswith(EX) and market_id in (body.get("local_id"), body.get("id")):
            return item
    msg = f"index {market_id!r} not found: seed the reference data first."
    raise RuntimeError(msg)


async def _business_days(api: Api, calendar: str, start: date, end: date) -> list[str]:
    resp = await api.client.post(
        "/v1/calendar/business-days",
        json={"calendar": calendar, "start_date": start.isoformat(), "end_date": end.isoformat()},
    )
    resp.raise_for_status()
    return [str(d) for d in resp.json()["dates"]]


async def _series_values(quote_id: str, start: str, end: str) -> dict[str, float]:
    """The market-data series values (decimal rates) dated ``start`` .. ``end``, by date.

    Read from the market-data service (``QUANTRA_MD_URL``, default the compose
    service); unreachable counts as an empty series.
    """

    base = os.environ.get("QUANTRA_MD_URL", "http://market_data:8082")
    try:
        async with httpx.AsyncClient(base_url=base, timeout=30.0) as md:
            resp = await md.get(
                f"/series/{quote_id}",
                params={
                    "start": f"{start}T00:00:00+00:00",
                    "end": f"{end}T00:00:00+00:00",
                    "limit": 50000,
                },
            )
    except httpx.HTTPError:
        return {}
    if resp.status_code != HTTPStatus.OK:
        return {}
    out: dict[str, float] = {}
    for point in resp.json():
        value = float(point["value"])
        out[str(point["as_of"])[:10]] = value / 100.0 if point.get("units") == "percent" else value
    return out


def _book_fixings(
    dates: list[str], series: dict[str, float], rate: float
) -> tuple[list[dict[str, Any]], int, int]:
    """Manual fixings an example-books index needs besides its series.

    ``dates`` are the business days of the index calendar (as the engine
    reads it). Days before the series' first value get the flat synthetic
    ``rate``. Days inside the series' range without a value (the index
    calendar fixes, the publisher did not: SOFR on Good Friday 2026, a bond
    market half day) carry the previous published value, which is how the
    publisher's own compounded index accrues over such a day. Days the
    series holds are left to it. Returns ``(fixings, flat, carried)``.
    """

    if not series:
        return [{"date": d, "value": rate} for d in dates], len(dates), 0
    first, last = min(series), max(series)
    out: list[dict[str, Any]] = []
    flat = carried = 0
    previous: float | None = None
    for day in dates:
        if day in series:
            previous = series[day]
            continue
        if day < first:
            out.append({"date": day, "value": rate})
            flat += 1
        elif day <= last and previous is not None:
            out.append({"date": day, "value": previous})
            carried += 1
    return out, flat, carried


# The series each book index reads its fixings from. The example indices carry
# none (the examples are self-contained); the books' own index rows do.
# The books' index rows have their own market id and family name
# (``BOOK_INDEX_IDS``), not the example's: the portal and the curve helpers find
# an index by that id, and the engine keeps fixings by family name, so a shared
# id or name let the example curves read the books' series fixings.
BOOK_INDEX_IDS: Final[dict[str, str]] = {
    "ESTR": "ESTR_BOOKS",
    "EURIBOR_6M": "EURIBOR_6M_BOOKS",
    "SOFR": "SOFR_BOOKS",
}
# The books' index rows, defined here in full: never copied from the example
# row of the same market id. A database upgraded from an old portal save can
# hold that row in an older shape (no ``currency`` column, body keys ``id`` /
# ``family``); a copy of it gave the books' index no currency (every trade on
# it refused) and the example's family name (fixings shared with the example).
BOOK_INDEX_DEFS: Final[dict[str, dict[str, Any]]] = {
    "ESTR": {
        "label": "ESTR",
        "kind": "Overnight",
        "currency": "EUR",
        "calendar": "TARGET",
        "day_counter": "Actual360",
        "body": {
            "index_type": "Overnight",
            "fixing_days": 0,
            "tenor_number": 0,
            "tenor_time_unit": "Days",
        },
    },
    "EURIBOR_6M": {
        "label": "Euribor 6M",
        "kind": "IBOR",
        "currency": "EUR",
        "calendar": "TARGET",
        "day_counter": "Actual360",
        "body": {
            "index_type": "Ibor",
            "fixing_days": 2,
            "tenor_number": 6,
            "tenor_time_unit": "Months",
            "end_of_month": False,
            "business_day_convention": "ModifiedFollowing",
        },
    },
    "SOFR": {
        "label": "SOFR",
        "kind": "Overnight",
        "currency": "USD",
        "calendar": "UnitedStatesGovernmentBond",
        "day_counter": "Actual360",
        "body": {
            "index_type": "Overnight",
            "fixing_days": 0,
            "tenor_number": 0,
            "tenor_time_unit": "Days",
        },
    },
}
BOOK_FIXINGS_SERIES: Final[dict[str, str]] = {
    "ESTR": "EUR.RATES.FRED.ECBESTRVOLWGTTRMDMNRT.1D.RATE",
    "EURIBOR_6M": "EUR.RATES.SYN.EURIBOR6M.1D.RATE",
    "SOFR": "USD.RATES.FRED.SOFR.1D.RATE",
}


def book_index_payload(market_id: str, name: str) -> dict[str, Any]:
    """The books' index row for ``market_id`` (:data:`BOOK_INDEX_DEFS`), without fixings."""

    spec = BOOK_INDEX_DEFS[market_id]
    own_id = BOOK_INDEX_IDS[market_id]
    body = dict(spec["body"])
    # Its own market id AND its own family name: the engine keeps index
    # fixings by QuantLib index name (family + tenor), so a copy named
    # "Euribor" would put the books' series fixings under the example
    # index's name, where the example curve's helpers read them (and the
    # engine's curve cache, keyed on the helper index's own fixings, would
    # keep that curve for later requests).
    body["local_id"] = own_id
    body["source_name"] = own_id
    series_id = BOOK_FIXINGS_SERIES.get(market_id)
    if series_id:
        body["fixings_source"] = {"kind": "series", "quote_id": series_id}
    return {
        "name": name,
        "kind": spec["kind"],
        "currency": spec["currency"],
        "calendar": spec["calendar"],
        "day_counter": spec["day_counter"],
        "body": body,
    }


async def _fixings_index(
    api: Api,
    market_id: str,
    *,
    name: str,
    rate: float,
    days_back: int,
    as_of: date,
) -> str:
    """The books' ``market_id`` index with the manual fixings its seasoned trades need.

    Defined from :data:`BOOK_INDEX_DEFS` (never from the example row). It reads
    its fixings from its market-data series (``fixings_source``) and keeps
    manual fixings only where the series has no value.
    """

    existing = await api.by_name("/v1/indices")
    if name in existing:
        return str(existing[name]["id"])
    payload = book_index_payload(market_id, name)
    body = payload["body"]
    label = BOOK_INDEX_DEFS[market_id]["label"]
    dates = await _business_days(
        api, str(payload["calendar"]), as_of - timedelta(days=days_back), as_of - timedelta(days=1)
    )
    series_id = BOOK_FIXINGS_SERIES.get(market_id)
    if series_id and dates:
        series = await _series_values(str(series_id), dates[0], dates[-1])
        fixings, flat, carried = _book_fixings(dates, series, rate)
        notes = []
        if flat:
            notes.append(
                f"{flat} day(s) before the series starts at flat {rate:.4%} (the example "
                f"curve's short rate, {SYNTHETIC[:-1].lower()})"
            )
        if carried:
            notes.append(
                f"{carried} day(s) the index calendar fixes and the publisher did not, "
                "at the previous published value"
            )
        body["fixings"] = fixings
        body["description"] = (
            f"{label} for the example books: fixings from the market-data series "
            f"{series_id}" + (f"; manual: {'; '.join(notes)}." if notes else ".")
        )
    else:
        body["fixings"] = [{"date": d, "value": rate} for d in dates]
        body["description"] = (
            f"{label} for the example books: fixings flat {rate:.4%} (the example "
            f"curve's short rate). {SYNTHETIC}"
        )
    return str((await api.create("/v1/indices", payload))["id"])


async def load_market(api: Api) -> Market:
    curves = await api.by_name("/v1/curves")
    sets = await api.by_name("/v1/curve-sets")
    indices = await api.by_name("/v1/indices")
    vols = await api.by_name("/v1/vol-surfaces")
    models = await api.by_name("/v1/swaption-models")
    credit = await api.by_name("/v1/credit-curves")
    eur_disc = _need(curves, f"{EX}EUR ESTR discount", "curve")
    eur_fwd = _need(curves, f"{EX}EUR Euribor 6M forward", "curve")
    usd_disc = _need(curves, f"{EX}USD SOFR discount", "curve")
    as_of = date.fromisoformat(str(eur_disc["reference_date"]))
    ids = {
        "eur_disc": str(eur_disc["id"]),
        "eur_fwd": str(eur_fwd["id"]),
        "usd_disc": str(usd_disc["id"]),
        "usd_div": str(_need(curves, f"{EX}USD equity dividend (flat 1.2%)", "curve")["id"]),
        "eur_hicp": str(_need(curves, f"{EX}EUR HICP zero inflation", "curve")["id"]),
        "cs_eur": str(_need(sets, f"{EX}EUR curve set", "curve set")["id"]),
        "cs_usd": str(_need(sets, f"{EX}USD curve set", "curve set")["id"]),
        "vol_swaption": str(
            _need(vols, f"{EX}EUR swaption normal vol (flat 72 bp)", "vol surface")["id"]
        ),
        "vol_equity": str(_need(vols, f"{EX}Equity Black vol (flat 20%)", "vol surface")["id"]),
        "model_bachelier": str(
            _need(models, f"{EX}Bachelier (normal vol)", "swaption model")["id"]
        ),
        "credit": str(
            _need(credit, f"{EX}EUR corporate senior (par spreads)", "credit curve")["id"]
        ),
        "idx_hicp": str(_index(indices, "EUHICP_EXAMPLE")["id"]),
    }
    short = {
        "estr": _short_rate(eur_disc),
        "euribor": _short_rate(eur_fwd),
        "sofr": _short_rate(usd_disc),
    }
    par = {
        "euribor": _pillars(eur_fwd, ("SwapHelper",)),
        "estr": _pillars(eur_disc, ("OISHelper",)),
        "sofr": _pillars(usd_disc, ("OISHelper",)),
    }
    for market_id, key, label, days in (
        ("ESTR", "estr", "ESTR", 400),
        ("EURIBOR_6M", "euribor", "Euribor 6M", 200),
        ("SOFR", "sofr", "SOFR", 400),
    ):
        ids[f"idx_{key}"] = await _fixings_index(
            api,
            market_id,
            name=f"{EX}{label} with fixings (books)",
            rate=short[key],
            days_back=days,
            as_of=as_of,
        )
    ids["fx_spot"] = await api.ensure(
        "/v1/fx-spots",
        {
            "name": f"{EX}EUR/USD spot (synthetic 1.0850)",
            "base_currency": "EUR",
            "quote_currency": "USD",
            "rate": 1.085,
            "spot_days": 2,
            "settlement_calendars": ["TARGET", "UnitedStates"],
            "business_day_convention": "Following",
            "body": {"description": f"EUR/USD spot for the example books. {SYNTHETIC}"},
        },
    )
    ids["model_hw"] = await api.ensure(
        "/v1/swaption-models",
        {
            "name": f"{EX}Hull-White lattice (synthetic a 3%, sigma 1%)",
            "kind": "HullWhiteLattice",
            "payload": {
                "param_mode": "Explicit",
                "hw_a": 0.03,
                "hw_sigma": 0.01,
                "lattice_steps": 50,
                "description": f"Bermudan swaptions of the example books. {SYNTHETIC}",
            },
        },
    )
    names = {
        "credit": f"{EX}EUR corporate senior (par spreads)",
        "vol_equity": f"{EX}Equity Black vol (flat 20%)",
    }
    index_market = {
        ids["idx_estr"]: BOOK_INDEX_IDS["ESTR"],
        ids["idx_euribor"]: BOOK_INDEX_IDS["EURIBOR_6M"],
        ids["idx_sofr"]: BOOK_INDEX_IDS["SOFR"],
    }
    market = Market(
        as_of=as_of,
        ids=ids,
        par=par,
        short_rates=short,
        names=names,
        index_market=index_market,
    )
    commodity = await api.by_name("/v1/commodity-swaps")
    # The rolling commodity swaps (quantra_common.commodity_examples): they price
    # at the examples' date and roll with them. The engine's dated commodity
    # examples price at 2026-11-13 only and stay out of the books.
    rolling = {name for name, *_ in commodity_examples.SWAP_RECIPES}
    market.commodity_swaps = [v for k, v in sorted(commodity.items()) if k in rolling]
    return market


# ---------------------------------------------------------------------------
# Trade generation
# ---------------------------------------------------------------------------


def _sched(calendar: str, frequency: str) -> dict[str, Any]:
    return {
        "calendar": calendar,
        "frequency": frequency,
        "convention": "ModifiedFollowing",
        "date_generation_rule": "Backward",
        "termination_date_convention": "ModifiedFollowing",
    }


def _legs(
    calendar: str, fixed_freq: str, fixed_dc: str, float_freq: str, float_dc: str | None
) -> dict[str, Any]:
    floating: dict[str, Any] = {
        "spread": 0.0,
        "payment_convention": "ModifiedFollowing",
        "schedule": _sched(calendar, float_freq),
    }
    if float_dc is not None:
        floating["day_counter"] = float_dc
    return {
        "fixed_leg": {
            "day_counter": fixed_dc,
            "payment_convention": "ModifiedFollowing",
            "schedule": _sched(calendar, fixed_freq),
        },
        "floating_leg": floating,
    }


@dataclass(slots=True)
class Draft:
    """One generated trade: its table, the row values and, for the products the
    portal edits, the form record its editor opens (see :func:`portal_rows`)."""

    kind: str
    book: str
    values: dict[str, Any]
    form: dict[str, Any] | None = None


# ---------------------------------------------------------------------------
# Portal save shape: a trade record (the list row the editor opens) + a priced row
# ---------------------------------------------------------------------------

# Product kind -> the ``appGraph`` the product page writes (the priced row id
# under the first key). FX forwards and commodity swaps have no portal save
# flow: their row is the trade.
GRAPH_KEYS: Final[dict[str, dict[str, Any]]] = {
    "swaps_ir": {"swapId": None, "curveSetId": "", "curveIds": {}},
    "swaptions": {
        "swaptionId": None,
        "curveSetId": "",
        "volSurfaceId": "",
        "swaptionModelId": "",
        "curveIds": {},
    },
    "bonds_fixed": {"bondId": None, "curveSetId": "", "curveIds": {}},
    "bonds_floating": {"bondId": None, "curveSetId": "", "indexId": "", "curveIds": {}},
    "cds": {"cdsId": None, "curveSetId": "", "creditCurveId": "", "curveIds": {}},
    "equity_options": {"equityOptionId": None, "volSurfaceId": "", "curveIds": {}},
    "swaps_inflation": {"swapsInflationId": None, "indexId": "", "curveIds": {}},
}
# Flat form records (the bond pages keep the fields at the top of the record).
FLAT_FORMS: Final[frozenset[str]] = frozenset({"bonds_fixed", "bonds_floating"})


def _form_schedule(leg: dict[str, Any], body: dict[str, Any]) -> dict[str, Any]:
    return {
        **leg["schedule"],
        "effective_date": body["effective_date"],
        "termination_date": body["termination_date"],
    }


def _form_legs(body: dict[str, Any], m: Market, rate: float) -> dict[str, Any]:
    fixed, floating = body["fixed_leg"], body["floating_leg"]
    index = m.index_market.get(str(body["pricing"].get("index_id")), BOOK_INDEX_IDS["EURIBOR_6M"])
    overnight = index in (BOOK_INDEX_IDS["ESTR"], BOOK_INDEX_IDS["SOFR"])
    return {
        "swap_type": body["swap_type"],
        "fixed_leg": {
            "notional": body["notional"],
            "rate": rate,
            "day_counter": fixed["day_counter"],
            "payment_convention": fixed["payment_convention"],
            "schedule": _form_schedule(fixed, body),
        },
        "floating_leg": {
            "notional": body["notional"],
            "spread": floating.get("spread", 0.0),
            "day_counter": floating.get("day_counter", "Actual360"),
            "payment_convention": floating["payment_convention"],
            "fixing_days": 0 if overnight else 2,
            "in_arrears": False,
            "schedule": _form_schedule(floating, body),
            "index": {"id": index},
        },
    }


def _bond_form(body: dict[str, Any], m: Market) -> dict[str, Any]:
    usd = body["pricing"].get("curve_set_id") == m.ids["cs_usd"]
    form: dict[str, Any] = {
        "settlementDays": body["settlement_days"],
        "faceAmount": body["face_amount"],
        "accrualDayCounter": body["accrual_day_counter"],
        "paymentConvention": body["payment_convention"],
        "redemption": body["redemption"],
        "issueDate": body["issue_date"],
        "effectiveDate": body["effective_date"],
        "terminationDate": body["termination_date"],
        "frequency": body["frequency"],
        "calendar": body["calendar"],
        "convention": body["convention"],
        "terminationDateConvention": body["termination_date_convention"],
        "endOfMonth": body["end_of_month"],
        "dateGenerationRule": body["date_generation_rule"],
        "discountCurveId": m.ids["usd_disc" if usd else "eur_disc"],
        "yieldDayCounter": body["yield"]["day_counter"],
        "yieldCompounding": body["yield"]["compounding"],
        "yieldFrequency": body["yield"]["frequency"],
    }
    if "coupon_rate" in body:
        form["couponRate"] = body["coupon_rate"]
        return form
    form.update(
        {
            "spread": body["spread"],
            "fixingDays": body["fixing_days"],
            "inArrears": body["in_arrears"],
            "frequencyFollowsIndex": True,
            "indexRefId": BOOK_INDEX_IDS["EURIBOR_6M"],
            "indexPeriodNumber": 6,
            "indexPeriodTimeUnit": "Months",
            "indexSettlementDays": 2,
            "indexCalendar": "TARGET",
            "indexBusinessDayConvention": "ModifiedFollowing",
            "indexEndOfMonth": False,
            "indexDayCounter": "Actual360",
            "forecastCurveId": m.ids["eur_fwd"],
            "useSameCurve": False,
        }
    )
    return form


def portal_form(kind: str, body: dict[str, Any], m: Market) -> dict[str, Any]:
    """The form record a product page writes for ``body`` (the priced request).

    The same shapes as the example portal rows (``seed_reference_entities``);
    the market (curves, surfaces, models, indices) is read by the editor from
    the priced row, so the form carries the trade only.
    """

    asof = {"as_of_date": m.as_of.isoformat()}
    if kind == "swaps_ir":
        return {
            "pricing": asof,
            "swaps": [{"vanilla_swap": _form_legs(body, m, body["fixed_rate"])}],
            "include_flows": True,
        }
    if kind == "swaptions":
        swaption: dict[str, Any] = {
            "exercise_type": body["exercise_type"],
            "settlement_type": body["settlement_type"],
            "settlement_method": body["settlement_method"],
            "exercise_date": body["exercise_date"],
            "underlying": _form_legs(body, m, body["strike"]),
        }
        if body.get("exercise_dates"):
            swaption["exercise_dates"] = list(body["exercise_dates"])
        return {"pricing": asof, "swaptions": [{"swaption": swaption}]}
    if kind in FLAT_FORMS:
        return _bond_form(body, m)
    if kind == "cds":
        cds = {k: body[k] for k in ("side", "notional", "running_coupon", "day_counter")}
        cds["business_day_convention"] = body["business_day_convention"]
        cds["schedule"] = dict(body["schedule"])
        return {
            "pricing": asof,
            "cds_list": [{"cds": cds, "credit_curve_id": m.names["credit"]}],
        }
    if kind == "equity_options":
        option = body["option"]
        return {
            "pricing": {**asof, "vol_surfaces": [{"id": m.names["vol_equity"]}]},
            "options": [
                {
                    "trade_id": option["trade_id"],
                    "option_type": option["option_type"],
                    "expiry_date": option["expiry_date"],
                    "strike": option["strike"],
                    "quantity": option["quantity"],
                    "multiplier": option["multiplier"],
                    "settlement_type": option["settlement"],
                    "underlying": {
                        "underlying_id": "EXAMPLE_EQ",
                        "spot": body["pricing"]["spot"]["value"],
                        "currency": "USD",
                    },
                }
            ],
        }
    if kind == "swaps_inflation":
        return {"pricing": asof, "swaps": [dict(body["swaps"][0])], "include_flows": True}
    msg = f"no portal form for {kind}"
    raise ValueError(msg)


def portal_rows(draft: Draft, priced_id: str, now: str) -> tuple[dict[str, Any], dict[str, Any]]:
    """``(priced row values, trade record values)`` of a portal save.

    The record (``request.__wrapper__``) is the row lists show and the editor
    opens: ``name`` = its route key (``local_id``), ``request.name`` = the
    display name, ``request.request`` = the form, ``appId`` = the priced row.
    The priced row is named after the record (``<local id> · priced``), as the
    portal names it; ``trade_info`` sits on the record.
    """

    local_id = str(draft.values["trade_info"]["trade_ref"])
    graph = dict(GRAPH_KEYS[draft.kind])
    first = next(iter(graph))
    graph[first] = priced_id
    priced = {
        "id": priced_id,
        "name": f"{local_id} · priced",
        "request": draft.values["request"],
        "trade_info": {},
    }
    common = {
        "__wrapper__": True,
        "local_id": local_id,
        "name": draft.values["name"],
        "createdAt": now,
        "updatedAt": now,
        "appId": priced_id,
        "appGraph": graph,
    }
    form = draft.form or {}
    request = (
        {**form, **common, "id": local_id}
        if draft.kind in FLAT_FORMS
        else {**common, "request": form}
    )
    record = {"name": local_id, "request": request, "trade_info": draft.values["trade_info"]}
    return priced, record


class TradeFactory:
    def __init__(self, market: Market, seed: int) -> None:
        self.m = market
        self.rng = random.Random(seed)  # noqa: S311 -- synthetic data, not crypto
        self.seq: Counter[str] = Counter()

    # -- common pieces --------------------------------------------------------

    def _info(self, prefix: str, trade_date: date) -> dict[str, Any]:
        self.seq[prefix] += 1
        return {
            "trade_ref": f"{prefix}-{trade_date.year}-{self.seq[prefix]:06d}",
            "external_id": f"FO-{self.rng.randint(10_000_000, 99_999_999)}",
            "counterparty": self.rng.choice(COUNTERPARTIES),
            "trade_date": trade_date.isoformat(),
        }

    def _trade_date(self, max_days: int = 3 * 365) -> date:
        d = self.m.as_of - timedelta(days=self.rng.randint(1, max_days))
        return add_weekdays(d, 1) if d.weekday() >= 5 else d  # noqa: PLR2004 -- weekend

    def _notional(self) -> float:
        return float(weighted(self.rng, NOTIONALS_M) * 1_000_000)

    def _live_swap_dates(self, max_tenor: int = 30) -> tuple[date, date, int]:
        """(trade date, start, tenor years) with maturity after as_of."""

        while True:
            trade_date = self._trade_date()
            tenor = weighted(self.rng, {k: v for k, v in TENORS.items() if k <= max_tenor})
            start = add_weekdays(trade_date, 2)
            if add_months(start, 12 * tenor) > self.m.as_of + timedelta(days=30):
                return trade_date, start, tenor

    def _rate(self, curve: str, years: float, spread_bp: float = 150.0) -> float:
        base = self.m.par_rate(curve, years)
        return round(base + self.rng.uniform(-spread_bp, spread_bp) / 10_000, 5)

    def _name(self, info: dict[str, Any], text_: str) -> str:
        return f"{info['trade_ref']} {text_}"

    def _row(
        self, kind: str, book: str, name: str, request: dict[str, Any], info: dict[str, Any]
    ) -> Draft:
        form = portal_form(kind, request, self.m) if kind in GRAPH_KEYS else None
        return Draft(kind, book, {"name": name, "request": request, "trade_info": info}, form)

    # -- makers ---------------------------------------------------------------

    def irs_euribor(self, book: str) -> Draft:
        trade_date, start, tenor = self._live_swap_dates()
        info = self._info("IRS", trade_date)
        side = self.rng.choice(["Payer", "Receiver"])
        body = {
            "notional": self._notional(),
            "fixed_rate": self._rate("euribor", tenor),
            "swap_type": side,
            "effective_date": start.isoformat(),
            "termination_date": add_months(start, 12 * tenor).isoformat(),
            **_legs("TARGET", "Annual", "Thirty360", "Semiannual", "Actual360"),
            "pricing": {
                "curve_set_id": self.m.ids["cs_eur"],
                "index_id": self.m.ids["idx_euribor"],
            },
        }
        name = self._name(info, f"EUR {tenor}Y {side.lower()} vs Euribor 6M")
        return self._row("swaps_ir", book, name, body, info)

    def ois_estr(self, book: str) -> Draft:
        trade_date, start, tenor = self._live_swap_dates()
        info = self._info("OIS", trade_date)
        side = self.rng.choice(["Payer", "Receiver"])
        body = {
            "notional": self._notional(),
            "fixed_rate": self._rate("estr", tenor),
            "swap_type": side,
            "effective_date": start.isoformat(),
            "termination_date": add_months(start, 12 * tenor).isoformat(),
            **_legs("TARGET", "Annual", "Actual360", "Annual", None),
            "pricing": {
                "curves": [{"id": self.m.ids["eur_disc"], "role": "discount"}],
                "index_id": self.m.ids["idx_estr"],
            },
        }
        name = self._name(info, f"EUR {tenor}Y {side.lower()} vs ESTR")
        return self._row("swaps_ir", book, name, body, info)

    def ois_sofr(self, book: str) -> Draft:
        trade_date, start, tenor = self._live_swap_dates()
        info = self._info("OIS", trade_date)
        side = self.rng.choice(["Payer", "Receiver"])
        body = {
            "notional": self._notional(),
            "fixed_rate": self._rate("sofr", tenor),
            "swap_type": side,
            "effective_date": start.isoformat(),
            "termination_date": add_months(start, 12 * tenor).isoformat(),
            **_legs("UnitedStates", "Annual", "Actual360", "Annual", None),
            "pricing": {"curve_set_id": self.m.ids["cs_usd"], "index_id": self.m.ids["idx_sofr"]},
        }
        name = self._name(info, f"USD {tenor}Y {side.lower()} vs SOFR")
        return self._row("swaps_ir", book, name, body, info)

    def _swaption_core(
        self, expiry_max: int, tenor_max: int, tenor_min: int = 1
    ) -> tuple[dict[str, Any], int, int]:
        while True:
            trade_date = self._trade_date(2 * 365)
            expiry = self.rng.choice([1, 2, 3, 5, 7, 10][: max(1, expiry_max)])
            exercise = add_months(trade_date, 12 * expiry)
            if exercise > self.m.as_of + timedelta(days=30):
                break
        # The example curves end at 30 years: the underlying ends within them.
        room = 29 - (exercise - self.m.as_of).days // 365
        tenors = {k: v for k, v in TENORS.items() if tenor_min <= k <= min(tenor_max, room)}
        tenor = weighted(self.rng, tenors)
        start = exercise + timedelta(days=4)
        end = add_months(start, 12 * tenor)
        body = {
            "notional": self._notional(),
            "strike": self._rate("euribor", (exercise - self.m.as_of).days / 365 + tenor),
            "swap_type": self.rng.choice(["Payer", "Receiver"]),
            "settlement_type": "Physical",
            "settlement_method": "PhysicalOTC",
            "exercise_date": exercise.isoformat(),
            "effective_date": start.isoformat(),
            "termination_date": end.isoformat(),
            **_legs("TARGET", "Annual", "Thirty360", "Semiannual", "Actual360"),
            "_trade_date": trade_date,
        }
        return body, expiry, tenor

    def swaption(self, book: str) -> Draft:
        body, expiry, tenor = self._swaption_core(6, 30)
        info = self._info("SWO", body.pop("_trade_date"))
        body["exercise_type"] = "European"
        body["pricing"] = {
            "curve_set_id": self.m.ids["cs_eur"],
            "index_id": self.m.ids["idx_euribor"],
            "vol_surface_id": self.m.ids["vol_swaption"],
            "swaption_model_id": self.m.ids["model_bachelier"],
        }
        name = self._name(info, f"EUR {expiry}Yx{tenor}Y {body['swap_type'].lower()} swaption")
        return self._row("swaptions", book, name, body, info)

    def bermudan(self, book: str) -> Draft:
        # At least two exercise dates (one a year from the first).
        body, expiry, tenor = self._swaption_core(3, 10, tenor_min=2)
        info = self._info("BSW", body.pop("_trade_date"))
        first = date.fromisoformat(body["exercise_date"])
        body["exercise_type"] = "Bermudan"
        body["exercise_dates"] = [add_months(first, 12 * k).isoformat() for k in range(tenor)]
        body["pricing"] = {
            "curve_set_id": self.m.ids["cs_eur"],
            "index_id": self.m.ids["idx_euribor"],
            "vol_surface_id": self.m.ids["vol_swaption"],
            "swaption_model_id": self.m.ids["model_hw"],
        }
        name = self._name(info, f"EUR {expiry}Yx{tenor}Y Bermudan {body['swap_type'].lower()}")
        return self._row("swaptions", book, name, body, info)

    def bond_fixed(self, book: str) -> Draft:
        trade_date, start, tenor = self._live_swap_dates()
        info = self._info("BND", trade_date)
        usd = self.rng.random() < 0.5  # noqa: PLR2004 -- half each
        # A round eighth of a percent near the par rate.
        coupon = max(0.00125, round(self._rate("sofr" if usd else "estr", tenor) * 800) / 800)
        body = {
            "face_amount": self._notional(),
            "coupon_rate": coupon,
            "settlement_days": 2,
            "redemption": 100.0,
            "frequency": "Semiannual" if usd else "Annual",
            "calendar": "UnitedStates" if usd else "TARGET",
            "convention": "Unadjusted",
            "termination_date_convention": "Unadjusted",
            "date_generation_rule": "Backward",
            "end_of_month": False,
            "accrual_day_counter": "ActualActualBond" if usd else "Actual365Fixed",
            "payment_convention": "Following",
            "yield": {
                "day_counter": "Actual360",
                "compounding": "Compounded",
                "frequency": "Annual",
            },
            "issue_date": start.isoformat(),
            "effective_date": start.isoformat(),
            "termination_date": add_months(start, 12 * tenor).isoformat(),
            "pricing": {"curve_set_id": self.m.ids["cs_usd" if usd else "cs_eur"]},
        }
        ccy = "USD" if usd else "EUR"
        name = self._name(info, f"{ccy} {tenor}Y {coupon:.3%} fixed bond")
        return self._row("bonds_fixed", book, name, body, info)

    def frn(self, book: str) -> Draft:
        trade_date, start, tenor = self._live_swap_dates(15)
        info = self._info("FRN", trade_date)
        spread = round(self.rng.uniform(0.0, 0.015), 4)
        body = {
            "face_amount": self._notional(),
            "spread": spread,
            "fixing_days": 2,
            "in_arrears": False,
            "settlement_days": 2,
            "redemption": 100.0,
            "frequency": "Semiannual",
            "calendar": "TARGET",
            "convention": "ModifiedFollowing",
            "termination_date_convention": "ModifiedFollowing",
            "date_generation_rule": "Backward",
            "end_of_month": False,
            "accrual_day_counter": "Actual360",
            "payment_convention": "ModifiedFollowing",
            "yield": {
                "day_counter": "Actual360",
                "compounding": "Compounded",
                "frequency": "Annual",
            },
            "issue_date": start.isoformat(),
            "effective_date": start.isoformat(),
            "termination_date": add_months(start, 12 * tenor).isoformat(),
            "pricing": {
                "curve_set_id": self.m.ids["cs_eur"],
                "index_id": self.m.ids["idx_euribor"],
            },
        }
        name = self._name(info, f"EUR {tenor}Y FRN Euribor 6M + {spread * 10_000:.0f} bp")
        return self._row("bonds_floating", book, name, body, info)

    def cds(self, book: str) -> Draft:
        # The example credit curve ends at 7 years: maturities stay within it.
        while True:
            trade_date = self._trade_date()
            years = self.rng.choice([1, 2, 3, 5, 5, 5, 7])
            start = trade_date + timedelta(days=1)
            end = add_months(start, 12 * years)
            if self.m.as_of + timedelta(days=60) < end <= add_months(self.m.as_of, 84):
                break
        info = self._info("CDS", trade_date)
        side = self.rng.choice(["Buyer", "Seller"])
        body = {
            "side": side,
            "notional": float(self.rng.choice([5, 10, 10, 20, 25, 50]) * 1_000_000),
            "running_coupon": self.rng.choice([0.01, 0.01, 0.05]),
            "day_counter": "Actual360",
            "business_day_convention": "Following",
            "schedule": {
                "calendar": "TARGET",
                "frequency": "Quarterly",
                "convention": "Following",
                "termination_date_convention": "Unadjusted",
                "date_generation_rule": "TwentiethIMM",
                "end_of_month": False,
                "effective_date": start.isoformat(),
                "termination_date": end.isoformat(),
            },
            "pricing": {
                "discount_curve_id": self.m.ids["eur_disc"],
                "credit_curve_id": self.m.ids["credit"],
            },
        }
        name = self._name(info, f"EUR {years}Y CDS protection {side.lower()} EXAMPLE_CORP")
        return self._row("cds", book, name, body, info)

    def fx_forward(self, book: str) -> Draft:
        trade_date = self._trade_date(365)
        months = self.rng.choice([1, 2, 3, 6, 6, 9, 12, 18, 24])
        maturity = add_months(trade_date, months)
        while maturity <= self.m.as_of + timedelta(days=7):
            maturity = add_months(maturity, 3)
        info = self._info("FXF", trade_date)
        years = (maturity - self.m.as_of).days / 365
        fwd = 1.085 * (1 + (self.m.short_rates["sofr"] - self.m.short_rates["estr"]) * years)
        direction = self.rng.choice(["BuyBase", "SellBase"])
        body = {
            "base_currency": "EUR",
            "quote_currency": "USD",
            "direction": direction,
            "base_notional": float(self.rng.choice([1, 2, 5, 10, 25, 50, 100]) * 1_000_000),
            "forward_rate": round(fwd + self.rng.uniform(-0.02, 0.02), 5),
            "maturity_date": maturity.isoformat(),
            "fx_spot": self.m.ids["fx_spot"],
            "base_discounting_curve": self.m.ids["eur_disc"],
            "quote_discounting_curve": self.m.ids["usd_disc"],
            "reporting_currency": "USD",
            "pricing": {
                "curves": [{"id": self.m.ids["eur_disc"]}, {"id": self.m.ids["usd_disc"]}],
                "fx_spots": [{"id": self.m.ids["fx_spot"]}],
            },
        }
        verb = "buy" if direction == "BuyBase" else "sell"
        # No date in the name: the forward rolls with the examples.
        name = self._name(info, f"EUR/USD forward {verb} EUR, {months} months")
        return self._row("fx_forwards", book, name, body, info)

    def inflation(self, book: str) -> Draft:
        # Starts one week after as_of: the example index holds the CPI fixings
        # of the months that start needs only (no seasoned inflation swaps).
        trade_date = add_weekdays(self.m.as_of, -self.rng.randint(0, 4))
        info = self._info("INF", trade_date)
        # The example inflation curve ends at 30 years.
        tenor = self.rng.choice([2, 3, 5, 5, 7, 10, 10, 15, 20, 25])
        start = self.m.as_of + timedelta(days=7)
        side = self.rng.choice(["Payer", "Receiver"])
        swap = {
            "swap_type": side,
            "notional": float(self.rng.choice([5, 10, 25, 50, 100]) * 1_000_000),
            "start_date": start.isoformat(),
            "maturity_date": add_months(start, 12 * tenor).isoformat(),
            "fixed_calendar": "TARGET",
            "fixed_convention": "ModifiedFollowing",
            "day_counter": "Actual365Fixed",
            "fixed_rate": round(0.0205 + self.rng.uniform(-0.005, 0.005), 5),
            "inflation_index_id": "EUHICP_EXAMPLE",
            "observation_lag": {"n": 3, "unit": "Months"},
            "observation_interpolation": "Linear",
            "adjust_observation_dates": False,
            "inflation_calendar": "NullCalendar",
            "inflation_convention": "Following",
        }
        body = {
            "swap_kind": "zero_coupon",
            "swaps": [{"zero_coupon_inflation_swap": swap}],
            "pricing": {
                "curves": [
                    {"curve_id": self.m.ids["eur_disc"], "role": "nominal"},
                    {"curve_id": self.m.ids["eur_hicp"], "role": "inflation"},
                ],
                "inflation_index_id": self.m.ids["idx_hicp"],
            },
        }
        name = self._name(info, f"EUR {tenor}Y zero-coupon inflation {side.lower()}")
        return self._row("swaps_inflation", book, name, body, info)

    def equity_option(self, book: str) -> Draft:
        trade_date = self._trade_date(365)
        months = self.rng.choice([3, 6, 6, 9, 12, 12, 18, 24, 36])
        expiry = add_months(trade_date, months)
        while expiry <= self.m.as_of + timedelta(days=14):
            expiry = add_months(expiry, 3)
        info = self._info("EQO", trade_date)
        kind = self.rng.choice(["Call", "Put"])
        strike = float(self.rng.choice(range(70, 135, 5)))
        body = {
            "option": {
                "trade_id": info["trade_ref"],
                "option_type": kind,
                "strike": strike,
                "quantity": float(self.rng.choice([100, 500, 1000, 2500, 5000, 10_000])),
                "multiplier": 1.0,
                "exercise_type": "European",
                "expiry_date": expiry.isoformat(),
                "settlement": "Physical",
            },
            "pricing": {
                "curves": [
                    {"curve_id": self.m.ids["usd_disc"], "role": "discount"},
                    {"curve_id": self.m.ids["usd_div"], "role": "dividend"},
                ],
                "vol_surface_id": self.m.ids["vol_equity"],
                "spot": {"value": 100.0},
            },
        }
        name = self._name(info, f"EXAMPLE_EQ {strike:.0f} {kind.lower()} {expiry.isoformat()}")
        return self._row("equity_options", book, name, body, info)

    def commodity(self, book: str) -> Draft:
        template = self.rng.choice(self.m.commodity_swaps)
        info = self._info("COM", add_weekdays(self.m.as_of, -self.rng.randint(1, 120)))
        scale = self.rng.choice([0.2, 0.5, 1.0, 2.0, 4.0, 10.0])
        legs = {}
        for key in ("leg1", "leg2"):
            leg = dict(template[key])
            quantity = dict(leg["quantity"])
            quantity["value"] = round(float(quantity["value"]) * scale, 2)
            leg["quantity"] = quantity
            if leg.get("price_type") == "CommodityFixedPrice":
                price = dict(leg["price"])
                price["price"] = round(float(price["price"]) * self.rng.uniform(0.95, 1.05), 2)
                leg["price"] = price
            legs[key] = leg
        label = str(template["name"]).removeprefix(EX)
        name = self._name(info, label[:200])
        return Draft(
            "commodity_swaps",
            book,
            {
                "name": name,
                "leg1": legs["leg1"],
                "leg2": legs["leg2"],
                "common_pricing": bool(template.get("common_pricing")),
                "trade_info": info,
            },
        )


# ---------------------------------------------------------------------------
# Writing
# ---------------------------------------------------------------------------


async def ensure_books(api: Api, keys: list[str]) -> tuple[dict[str, str], list[str]]:
    """Create the books ``keys`` names (and the rates desk); returns (ids, newly created)."""

    existing = await api.by_name("/v1/books")
    ids: dict[str, str] = {}
    created: list[str] = []
    if any(BOOKS[k][0] == "rates" for k in keys):
        if RATES_DESK in existing:
            ids["rates"] = str(existing[RATES_DESK]["id"])
        else:
            ids["rates"] = str(
                (await api.create("/v1/books", {"name": RATES_DESK, "currency": "EUR"}))["id"]
            )
    for key in keys:
        parent, name, currency = BOOKS[key]
        if name in existing:
            ids[key] = str(existing[name]["id"])
            continue
        payload: dict[str, Any] = {
            "name": name,
            "currency": currency,
            "description": f"Example book seeded with synthetic trades. {SYNTHETIC}",
        }
        if parent is not None:
            payload["parent_book_id"] = ids[parent]
        ids[key] = str((await api.create("/v1/books", payload))["id"])
        created.append(key)
    return ids, created


def _trade_reason(kind: str) -> str:
    """The creation reason of a book trade row: what the roll job registers it by."""

    if kind == "commodity_swaps":
        return commodity_examples.ROLLING_REASON
    if kind in BOOK_ROLLING_TABLES:
        return BOOK_ROLLING_REASON
    return REASON


def _marked(kind: str, request: dict[str, Any], as_of: date) -> dict[str, Any]:
    """``request`` with the roll marker when ``kind`` rolls with the examples."""

    if kind not in BOOK_ROLLING_TABLES:
        return request
    return {**request, SEED_MARKER_KEY: marker(as_of)}


async def write_drafts(
    engine: AsyncEngine,
    owner_uid: str,
    book_ids: dict[str, str],
    drafts: list[Draft],
    as_of: date,
) -> dict[str, int]:
    """Insert the trades and their positions, one transaction per ``CHUNK`` trades.

    The trades of :data:`BOOK_ROLLING_TABLES` carry the roll marker (anchored
    at ``as_of``) in the priced row and in the record, and the creation reason
    ``BOOK_ROLLING_REASON``: ``roll-curve-dates`` moves them with the examples.
    """

    written: Counter[str] = Counter()
    positions = CrudRepository(POSITIONS_SPEC, rw_engine=engine)
    for start in range(0, len(drafts), CHUNK):
        chunk = drafts[start : start + CHUNK]
        async with engine.begin() as conn:
            by_kind: dict[str, list[Draft]] = {}
            for draft in chunk:
                by_kind.setdefault(draft.kind, []).append(draft)
            pos_values: list[dict[str, Any]] = []
            now = datetime.now(UTC).isoformat().replace("+00:00", "Z")
            for kind, items in by_kind.items():
                repo = CrudRepository(PRODUCT_KINDS[kind][0], rw_engine=engine)
                if kind in GRAPH_KEYS:
                    # A portal save: the priced rows first (the record's
                    # summary is read from its priced row), then the records.
                    pairs = [portal_rows(d, str(uuid.uuid4()), now) for d in items]
                    await repo.bulk_insert_in(
                        conn,
                        owner_uid=owner_uid,
                        values_list=[
                            {**p, "request": _marked(kind, p["request"], as_of)} for p, _r in pairs
                        ],
                        change_reason=_trade_reason(kind),
                    )
                    values = [
                        {**r, "request": _marked(kind, r["request"], as_of)} for _p, r in pairs
                    ]
                else:
                    values = [
                        {**d.values, "request": _marked(kind, d.values["request"], as_of)}
                        if "request" in d.values
                        else d.values
                        for d in items
                    ]
                ids = await repo.bulk_insert_in(
                    conn,
                    owner_uid=owner_uid,
                    values_list=values,
                    # Commodity swaps roll with their market, the BOOK_ROLLING_TABLES
                    # trades with the examples (roll-curve-dates registers them by
                    # this reason).
                    change_reason=_trade_reason(kind),
                )
                written[kind] += len(ids)
                pos_values.extend(
                    {
                        "book_id": book_ids[d.book],
                        "product_kind": kind,
                        "trade_id": trade_id,
                        "quantity": 1.0,
                        "external_id": None,
                        "note": None,
                    }
                    for d, trade_id in zip(items, ids, strict=True)
                )
            await positions.bulk_insert_in(
                conn, owner_uid=owner_uid, values_list=pos_values, change_reason=REASON
            )
        print(f"  {min(start + CHUNK, len(drafts))}/{len(drafts)} trades", flush=True)
    return dict(written)


async def ensure_snapshot(api: Api, as_of: date, *, rebuilt: bool = False) -> str:
    """``Example · Books EOD <as_of>`` (idempotent by name).

    After a rebuild an existing snapshot of that name may predate the market
    objects the new trades use: a fresh one, ``... (rebuilt)``, is taken.
    """

    name = f"{EX}Books EOD {as_of.isoformat()}"
    existing = await api.by_name("/v1/market-snapshots")
    if rebuilt and name in existing:
        name = f"{name} (rebuilt)"
    if name in existing:
        return str(existing[name]["id"])
    resp = await api.client.post(
        "/v1/market-snapshots",
        json={
            "name": name,
            "as_of": as_of.isoformat(),
            "scope": "all",
            "note": "Market of the example books at the date they were seeded.",
        },
        headers={"X-Change-Reason": REASON},
        timeout=300.0,
    )
    if resp.status_code != httpx.codes.CREATED:
        msg = f"snapshot: {resp.status_code}: {resp.text[:400]}"
        raise RuntimeError(msg)
    return str(resp.json()["id"])


async def owner_of(engine: AsyncEngine, book_id: str) -> str:
    async with engine.connect() as conn:
        return str(
            (
                await conn.execute(
                    text("SELECT owner_uid FROM app.books WHERE id = CAST(:id AS uuid)"),
                    {"id": book_id},
                )
            ).scalar_one()
        )


# ---------------------------------------------------------------------------
# Verification: price a sample per product
# ---------------------------------------------------------------------------


async def verify(
    api: Api,
    engine: AsyncEngine,
    owner_uid: str,
    book_ids: list[str],
    as_of: date,
    *,
    snapshot_id: str,
    per_product: int,
    concurrency: int,
) -> dict[str, dict[str, Any]]:
    sample: dict[str, list[str]] = {}
    async with engine.connect() as conn:
        for kind, (spec, _path) in PRODUCT_KINDS.items():
            # A position holds the trade record; the price route reads the
            # priced row it points at (as the portal prices a saved trade).
            rows = await conn.execute(
                text(
                    "SELECT COALESCE(t.priced_row_id, t.id)::text AS id "  # noqa: S608
                    f"FROM app.positions AS p JOIN app.{spec.table} AS t ON t.id = p.trade_id "
                    "WHERE p.owner_uid = :uid AND p.deleted_at IS NULL "
                    "AND p.product_kind = :kind AND p.book_id = ANY(CAST(:books AS uuid[])) "
                    "ORDER BY md5(p.trade_id::text) LIMIT :n"
                ),
                {"uid": owner_uid, "kind": kind, "books": book_ids, "n": per_product},
            )
            ids = [str(r[0]) for r in rows]
            if ids:
                sample[kind] = ids
    sem = asyncio.Semaphore(concurrency)
    report: dict[str, dict[str, Any]] = {}

    async def one(kind: str, trade_id: str) -> tuple[int, str]:
        route, key = PRICE_ROUTES[kind]
        body: dict[str, Any] = {key: trade_id}
        body["as_of"] = as_of.isoformat()
        body["market_snapshot_id"] = snapshot_id
        async with sem:
            resp = await api.client.post(route, json=body, timeout=300.0)
        return resp.status_code, resp.text[:300]

    for kind, ids in sample.items():
        started = time.monotonic()
        results = await asyncio.gather(*(one(kind, i) for i in ids))
        codes = Counter(code for code, _ in results)
        errors = [t for code, t in results if code != httpx.codes.OK][:3]
        report[kind] = {
            "priced": codes.get(httpx.codes.OK, 0),
            "of": len(ids),
            "seconds": round(time.monotonic() - started, 1),
            "codes": dict(codes),
            "errors": errors,
        }
        print(f"  verify {kind}: {report[kind]['priced']}/{len(ids)} priced", flush=True)
    return report


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------


# ---------------------------------------------------------------------------
# Rebuilding books written by an older seed
# ---------------------------------------------------------------------------

# A position of a seeded book is current when its trade was created with the
# reason the roll job registers for its kind (``_trade_reason``). A book that
# holds a seeded position of a rolling kind whose trade was not (written by
# 0.12.0 or earlier: dated commodity swaps, forwards and inflation swaps that
# stop pricing as dates pass) is rebuilt.
_STALE_SQL: Final[str] = """
    SELECT p.book_id::text AS book_id, count(*) AS n
    FROM app.positions AS p
    JOIN app.entity_versions AS pv
      ON pv.entity_type = 'positions' AND pv.entity_id = p.id
     AND pv.change_type = 'create' AND pv.change_reason = :reason
    WHERE p.owner_uid = :owner AND p.deleted_at IS NULL
      AND p.book_id = ANY(CAST(:books AS uuid[]))
      AND p.product_kind = ANY(CAST(:kinds AS text[]))
      AND NOT EXISTS (
        SELECT 1 FROM app.entity_versions AS tv
        WHERE tv.entity_type = p.product_kind AND tv.entity_id = p.trade_id
          AND tv.change_type = 'create'
          AND tv.change_reason = CASE p.product_kind
                WHEN 'commodity_swaps' THEN :commodity_reason ELSE :book_reason END
      )
    GROUP BY p.book_id
"""

# The seeded positions of the books being rebuilt and their trade rows: the
# position created by this seed, the trade created by this seed (never an
# example: their names start with ``Example · ``), and no other live
# position anywhere holds it (a trade someone put in their own book stays).
_SEEDED_POSITIONS_SQL: Final[str] = """
    SELECT p.id::text AS id, p.product_kind AS kind, p.trade_id::text AS trade_id
    FROM app.positions AS p
    JOIN app.entity_versions AS pv
      ON pv.entity_type = 'positions' AND pv.entity_id = p.id
     AND pv.change_type = 'create' AND pv.change_reason = :reason
    WHERE p.owner_uid = :owner AND p.deleted_at IS NULL
      AND p.book_id = ANY(CAST(:books AS uuid[]))
"""


def _trade_rows_sql(table: str, *, has_request: bool) -> str:
    # ``table`` comes from PRODUCT_KINDS (fixed identifiers). A portal save's
    # record points at its priced row (``request.appId``); tables without a
    # ``request`` column (commodity swaps) have no such pair.
    priced = "t.request ->> 'appId'" if has_request else "NULL"
    return f"""
        SELECT t.id::text AS id, {priced} AS priced_id
        FROM app.{table} AS t
        JOIN app.entity_versions AS v
          ON v.entity_type = :table AND v.entity_id = t.id
         AND v.change_type = 'create' AND v.change_reason = ANY(CAST(:reasons AS text[]))
        WHERE t.owner_uid = :owner AND t.deleted_at IS NULL
          AND t.id = ANY(CAST(:ids AS uuid[]))
          AND t.name NOT LIKE :example_prefix
          AND NOT EXISTS (
            SELECT 1 FROM app.positions AS o
            WHERE o.trade_id = t.id AND o.deleted_at IS NULL
              AND o.id <> ALL(CAST(:positions AS uuid[]))
          )
    """  # noqa: S608


def _priced_rows_sql(table: str) -> str:
    return f"""
        SELECT t.id::text AS id
        FROM app.{table} AS t
        JOIN app.entity_versions AS v
          ON v.entity_type = :table AND v.entity_id = t.id
         AND v.change_type = 'create' AND v.change_reason = ANY(CAST(:reasons AS text[]))
        WHERE t.owner_uid = :owner AND t.deleted_at IS NULL
          AND t.id = ANY(CAST(:ids AS uuid[]))
          AND t.name NOT LIKE :example_prefix
    """  # noqa: S608


_SEED_TRADE_REASONS: Final[tuple[str, ...]] = (
    REASON,
    BOOK_ROLLING_REASON,
    commodity_examples.ROLLING_REASON,
)


async def stale_books(engine: AsyncEngine, owner_uid: str, book_ids: dict[str, str]) -> list[str]:
    """Keys of the existing books written by an older seed (see :data:`_STALE_SQL`)."""

    if not book_ids:
        return []
    async with engine.connect() as conn:
        rows = await conn.execute(
            text(_STALE_SQL),
            {
                "owner": owner_uid,
                "reason": REASON,
                "books": list(book_ids.values()),
                "kinds": [*BOOK_ROLLING_TABLES, "commodity_swaps"],
                "commodity_reason": commodity_examples.ROLLING_REASON,
                "book_reason": BOOK_ROLLING_REASON,
            },
        )
        stale = {str(r[0]) for r in rows}
    return [key for key, bid in book_ids.items() if bid in stale]


async def retire_seeded_positions(
    engine: AsyncEngine, owner_uid: str, book_ids: list[str]
) -> dict[str, int]:
    """Soft-delete what this seed wrote into ``book_ids``: its positions and trades.

    Only rows whose creation carries this seed's reasons, never an example
    (``Example · ...``) and never a trade another live position holds. The
    books stay (runs and P&L reports keep pointing at them); deleted rows stay
    readable in their history. One transaction.
    """

    removed: Counter[str] = Counter()
    async with engine.begin() as conn:
        positions = [
            dict(r)
            for r in (
                await conn.execute(
                    text(_SEEDED_POSITIONS_SQL),
                    {"owner": owner_uid, "reason": REASON, "books": book_ids},
                )
            )
            .mappings()
            .all()
        ]
        if not positions:
            return {}
        position_ids = [p["id"] for p in positions]
        by_kind: dict[str, list[str]] = {}
        for p in positions:
            by_kind.setdefault(str(p["kind"]), []).append(str(p["trade_id"]))
        common = {
            "owner": owner_uid,
            "reasons": list(_SEED_TRADE_REASONS),
            "example_prefix": f"{EX}%",
        }
        for kind, trade_ids in sorted(by_kind.items()):
            spec = PRODUCT_KINDS[kind][0]
            rows = (
                (
                    await conn.execute(
                        text(
                            _trade_rows_sql(spec.table, has_request="request" in spec.jsonb_columns)
                        ),
                        {
                            **common,
                            "table": spec.table,
                            "ids": trade_ids,
                            "positions": position_ids,
                        },
                    )
                )
                .mappings()
                .all()
            )
            ids = [str(r["id"]) for r in rows]
            priced_ids = [str(r["priced_id"]) for r in rows if r["priced_id"]]
            if priced_ids:
                priced = await conn.execute(
                    text(_priced_rows_sql(spec.table)),
                    {**common, "table": spec.table, "ids": priced_ids},
                )
                ids.extend(str(r[0]) for r in priced)
            repo = CrudRepository(spec, rw_engine=engine)
            deleted = await repo.soft_delete_in(
                conn, owner_uid=owner_uid, resource_ids=ids, change_reason=REBUILD_REASON
            )
            removed[kind] += len(deleted)
        deleted_positions = await CrudRepository(POSITIONS_SPEC, rw_engine=engine).soft_delete_in(
            conn, owner_uid=owner_uid, resource_ids=position_ids, change_reason=REBUILD_REASON
        )
        removed["positions"] = len(deleted_positions)
    return dict(removed)


def _plan(size: str) -> list[tuple[str, str, int]]:
    # The small plan first in both sizes: its trades get the same references
    # (``IRS-2024-000001``...) whichever size runs, so ``large`` after ``small``
    # skips the multi-asset desk the earlier run wrote and numbers its own
    # trades after them (no name taken twice).
    if size == "small":
        return list(PLAN_SMALL)
    return [*PLAN_SMALL, *PLAN_LARGE]


def _row_names(draft: Draft) -> list[str]:
    """The names the draft's rows take (a portal save: record and priced row)."""

    if draft.kind in GRAPH_KEYS:
        ref = str(draft.values["trade_info"]["trade_ref"])
        return [ref, f"{ref} · priced"]
    return [str(draft.values["name"])]


async def drop_taken(
    engine: AsyncEngine, owner_uid: str, drafts: list[Draft]
) -> tuple[list[Draft], int]:
    """Leave out drafts whose row names exist already (another seed run wrote them)."""

    by_table: dict[str, set[str]] = {}
    for d in drafts:
        by_table.setdefault(PRODUCT_KINDS[d.kind][0].table, set()).update(_row_names(d))
    taken: set[str] = set()
    async with engine.connect() as conn:
        for table, names in by_table.items():
            rows = await conn.execute(
                text(
                    f"SELECT name FROM app.{table} WHERE owner_uid = :owner "  # noqa: S608
                    "AND deleted_at IS NULL AND name = ANY(CAST(:names AS text[]))"
                ),
                {"owner": owner_uid, "names": sorted(names)},
            )
            taken.update(str(r[0]) for r in rows)
    kept = [d for d in drafts if not taken.intersection(_row_names(d))]
    return kept, len(drafts) - len(kept)


async def run(args: argparse.Namespace) -> int:
    size = args.size
    if size not in ("small", "large"):
        print("seed_demo_books: QUANTRA_SEED_DEMO_BOOKS is not set: nothing to seed.")
        return 0
    dsn = os.environ.get("POSTGRES_DSN_APP_RW", "")
    if not dsn:
        print("seed_demo_books: POSTGRES_DSN_APP_RW is required.", file=sys.stderr)
        return 2
    started = time.monotonic()
    engine = create_async_engine(dsn)
    try:
        async with httpx.AsyncClient(base_url=args.url, timeout=120.0) as client:
            api = Api(client)
            market = await load_market(api)
            plan = _plan(size)
            book_keys = list(dict.fromkeys(book for book, _maker, _n in plan))
            book_ids, created = await ensure_books(api, book_keys)
            owner_uid = await owner_of(engine, book_ids[book_keys[0]])
            existing = {k: book_ids[k] for k in book_keys if k not in created}
            rebuilt = await stale_books(engine, owner_uid, existing)
            if rebuilt:
                removed = await retire_seeded_positions(
                    engine, owner_uid, [book_ids[k] for k in rebuilt]
                )
                print(
                    "seed_demo_books: books written by an older seed, rebuilt: "
                    f"{', '.join(BOOKS[k][1] for k in rebuilt)}; removed {removed}"
                )
                created.extend(rebuilt)
            factory = TradeFactory(market, args.seed)
            drafts: list[Draft] = []
            for book, maker, count in plan:
                make: Callable[[str], Draft] = getattr(factory, maker)
                batch = [make(book) for _ in range(count)]
                if book in created:
                    drafts.extend(batch)
            skipped = [BOOKS[k][1] for k in book_keys if k not in created]
            if skipped:
                print(f"seed_demo_books: books already seeded, skipped: {', '.join(skipped)}")
            drafts, clashes = await drop_taken(engine, owner_uid, drafts)
            if clashes:
                print(
                    f"seed_demo_books: {clashes} trade(s) left out: a trade with the same "
                    "name exists already (seeded by an earlier run)"
                )
            print(f"seed_demo_books: as_of {market.as_of}, writing {len(drafts)} trades")
            write_started = time.monotonic()
            written = (
                await write_drafts(engine, owner_uid, book_ids, drafts, market.as_of)
                if drafts
                else {}
            )
            write_seconds = time.monotonic() - write_started
            snapshot_id = await ensure_snapshot(api, market.as_of, rebuilt=bool(rebuilt))
            total = time.monotonic() - started
            print(
                f"seed_demo_books: {sum(written.values())} trades {dict(written)} in "
                f"{write_seconds:.1f} s (whole seed {total:.1f} s); snapshot {snapshot_id}"
            )
            if args.verify:
                report = await verify(
                    api,
                    engine,
                    owner_uid,
                    [book_ids[k] for k in book_keys],
                    market.as_of,
                    snapshot_id=snapshot_id,
                    per_product=args.verify,
                    concurrency=args.concurrency,
                )
                failed = {k: v for k, v in report.items() if v["priced"] != v["of"]}
                for kind, item in report.items():
                    print(f"verify {kind}: {item}")
                if failed:
                    return 1
    finally:
        await engine.dispose()
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument(
        "--size",
        choices=["small", "large", "off"],
        default=(os.environ.get("QUANTRA_SEED_DEMO_BOOKS") or "off").strip().lower(),
    )
    parser.add_argument(
        "--url", default=os.environ.get("QUANTRA_ORCH_URL", "http://localhost:8080")
    )
    parser.add_argument("--seed", type=int, default=SEED)
    parser.add_argument(
        "--verify", type=int, default=0, help="Price this many trades per product (0 = no)."
    )
    parser.add_argument("--concurrency", type=int, default=8)
    args = parser.parse_args(argv)
    return asyncio.run(run(args))


if __name__ == "__main__":
    raise SystemExit(main())
