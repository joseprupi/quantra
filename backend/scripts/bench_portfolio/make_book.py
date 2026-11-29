"""Build a synthetic trade book over the seeded example market data (portfolio P0).

Usage (from ``backend/``, against an isolated stack seeded with
``QUANTRA_SEED_EXAMPLES=1``; see ``docs/portfolio-bench.md``)::

    uv run python scripts/bench_portfolio/make_book.py --size 10000
    uv run python scripts/bench_portfolio/make_book.py --size 100 --kind hw-bermudan

Kinds:

* ``vanilla`` (default): ~60 % IR swaps (EUR vs Euribor 6M on the EUR curve set,
  EUR vs ESTR on the EUR discount curve, USD vs SOFR on the USD curve set),
  20 % fixed bonds (USD and EUR curve sets), 10 % CDS (EUR discount + the
  example credit curve), 10 % European swaptions (EUR curve set, flat normal
  vol, Bachelier). Random notionals / rates / maturities 1-10 y, payer and
  receiver, buyer and seller.
* ``hw-bermudan``: N Bermudan swaptions on a Hull-White lattice (explicit
  parameters), the "expensive" class.
* ``hw-calibrated``: N European swaptions on a Hull-White model calibrated in
  the request to a swaption basket on a synthetic smile cube (the engine
  refuses HW calibration on a cube: a typed 422 per trade).
* ``hw-calibrated-flat``: the same on the example flat normal-vol surface (the
  basket's swap index is registered for constant / ATM-matrix surfaces).

Every trade is written through the product CRUD route (``POST /v1/<product>``)
with bounded concurrency; the ids land in ``pfbench_out/book_<name>.json``.
Deterministic: the RNG is seeded with ``--seed`` (default 20261120) + size.
All numbers are synthetic (as the seeded examples are).
"""

from __future__ import annotations

import argparse
import asyncio
import json
import random
import time
from datetime import date, timedelta
from typing import Any

import httpx
from _common import (
    AS_OF,
    BENCH_PREFIX,
    BOOK_DIR,
    PRODUCT_PATHS,
    JsonDict,
    MarketIds,
    book_path,
    lookup_market_ids,
    stack_config,
)

START = AS_OF + timedelta(days=7)

# Swap mix: below EURIBOR_SHARE -> EUR vs Euribor 6M, below ESTR_CUTOFF -> EUR
# vs ESTR, else USD vs SOFR. Bonds: USD below USD_BOND_SHARE, else EUR.
EURIBOR_SHARE = 0.5
ESTR_CUTOFF = 0.75
USD_BOND_SHARE = 0.5


def _add_years(d: date, years: int) -> date:
    try:
        return d.replace(year=d.year + years)
    except ValueError:  # 29 Feb
        return d.replace(year=d.year + years, day=28)


def _sched(calendar: str, frequency: str) -> JsonDict:
    return {
        "calendar": calendar,
        "frequency": frequency,
        "convention": "ModifiedFollowing",
        "date_generation_rule": "Forward",
        "termination_date_convention": "ModifiedFollowing",
    }


def _notional(rng: random.Random) -> float:
    return float(rng.randint(1, 100) * 1_000_000)


def _rate(rng: random.Random, lo: float, hi: float) -> float:
    return round(rng.uniform(lo, hi), 5)


def swap_ir(rng: random.Random, m: MarketIds) -> JsonDict:
    years = rng.randint(1, 10)
    end = _add_years(START, years).isoformat()
    flavour = rng.random()
    body: JsonDict = {
        "notional": _notional(rng),
        "fixed_rate": _rate(rng, 0.01, 0.05),
        "swap_type": rng.choice(["Payer", "Receiver"]),
        "effective_date": START.isoformat(),
        "termination_date": end,
    }
    if flavour < EURIBOR_SHARE:  # EUR vs Euribor 6M, curve set
        body["fixed_leg"] = {
            "day_counter": "Thirty360",
            "payment_convention": "ModifiedFollowing",
            "schedule": _sched("TARGET", "Annual"),
        }
        body["floating_leg"] = {
            "spread": 0.0,
            "day_counter": "Actual360",
            "payment_convention": "ModifiedFollowing",
            "schedule": _sched("TARGET", "Semiannual"),
        }
        body["pricing"] = {"curve_set_id": m.cs_eur, "index_id": m.idx_euribor6m}
    elif flavour < ESTR_CUTOFF:  # EUR vs ESTR (OIS), the discount curve only
        body["fixed_leg"] = {
            "day_counter": "Actual360",
            "payment_convention": "ModifiedFollowing",
            "schedule": _sched("TARGET", "Annual"),
        }
        body["floating_leg"] = {
            "spread": 0.0,
            "payment_convention": "ModifiedFollowing",
            "schedule": _sched("TARGET", "Annual"),
        }
        body["pricing"] = {
            "curves": [{"id": m.eur_disc, "role": "discount"}],
            "index_id": m.idx_estr,
        }
    else:  # USD vs SOFR (OIS), curve set
        body["fixed_leg"] = {
            "day_counter": "Actual360",
            "payment_convention": "ModifiedFollowing",
            "schedule": _sched("UnitedStates", "Annual"),
        }
        body["floating_leg"] = {
            "spread": 0.0,
            "payment_convention": "ModifiedFollowing",
            "schedule": _sched("UnitedStates", "Annual"),
        }
        body["pricing"] = {"curve_set_id": m.cs_usd, "index_id": m.idx_sofr}
    return body


def bond_fixed(rng: random.Random, m: MarketIds) -> JsonDict:
    years = rng.randint(1, 10)
    usd = rng.random() < USD_BOND_SHARE
    return {
        "face_amount": 100.0,
        "coupon_rate": _rate(rng, 0.01, 0.06),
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
        "yield": {"day_counter": "Actual360", "compounding": "Compounded", "frequency": "Annual"},
        "issue_date": START.isoformat(),
        "effective_date": START.isoformat(),
        "termination_date": _add_years(START, years).isoformat(),
        "pricing": {"curve_set_id": m.cs_usd if usd else m.cs_eur},
    }


def cds(rng: random.Random, m: MarketIds) -> JsonDict:
    # The example credit curve's last pillar is 7 y and the engine does not
    # extrapolate hazard rates: a longer CDS is refused (422).
    years = rng.randint(1, 7)
    return {
        "side": rng.choice(["Buyer", "Seller"]),
        "notional": _notional(rng),
        "running_coupon": rng.choice([0.01, 0.05]),
        "day_counter": "Actual360",
        "business_day_convention": "Following",
        "schedule": {
            "calendar": "TARGET",
            "frequency": "Quarterly",
            "convention": "Following",
            "termination_date_convention": "Unadjusted",
            "date_generation_rule": "TwentiethIMM",
            "end_of_month": False,
            "effective_date": START.isoformat(),
            "termination_date": _add_years(START, years).isoformat(),
        },
        "pricing": {"discount_curve_id": m.eur_disc, "credit_curve_id": m.credit},
    }


def _swaption_core(rng: random.Random, *, expiry_years: int, tenor_years: int) -> JsonDict:
    exercise = _add_years(AS_OF, expiry_years)
    start = exercise + timedelta(days=4)
    end = _add_years(start, tenor_years)
    return {
        "notional": _notional(rng),
        "strike": _rate(rng, 0.015, 0.04),
        "swap_type": rng.choice(["Payer", "Receiver"]),
        "settlement_type": "Physical",
        "settlement_method": "PhysicalOTC",
        "exercise_date": exercise.isoformat(),
        "effective_date": start.isoformat(),
        "termination_date": end.isoformat(),
        "fixed_leg": {
            "day_counter": "Thirty360",
            "payment_convention": "ModifiedFollowing",
            "schedule": _sched("TARGET", "Annual"),
        },
        "floating_leg": {
            "spread": 0.0,
            "day_counter": "Actual360",
            "payment_convention": "ModifiedFollowing",
            "schedule": _sched("TARGET", "Semiannual"),
        },
    }


def swaption(rng: random.Random, m: MarketIds) -> JsonDict:
    body = _swaption_core(rng, expiry_years=rng.randint(1, 5), tenor_years=rng.randint(1, 10))
    body["exercise_type"] = "European"
    body["pricing"] = {
        "curve_set_id": m.cs_eur,
        "index_id": m.idx_euribor6m,
        "vol_surface_id": m.vol_swaption,
        "swaption_model_id": m.model_bachelier,
    }
    return body


def swaption_hw_bermudan(rng: random.Random, m: MarketIds, model_id: str) -> JsonDict:
    expiry, tenor = rng.randint(1, 3), rng.randint(3, 10)
    body = _swaption_core(rng, expiry_years=expiry, tenor_years=tenor)
    first = date.fromisoformat(body["exercise_date"])
    body["exercise_type"] = "Bermudan"
    body["exercise_dates"] = [_add_years(first, k).isoformat() for k in range(tenor)]
    body["pricing"] = {
        "curve_set_id": m.cs_eur,
        "index_id": m.idx_euribor6m,
        "vol_surface_id": m.vol_swaption,
        "swaption_model_id": model_id,
    }
    return body


def swaption_hw_calibrated(
    rng: random.Random, m: MarketIds, model_id: str, vol_id: str
) -> JsonDict:
    body = swaption(rng, m)
    body["pricing"] = {**body["pricing"], "swaption_model_id": model_id, "vol_surface_id": vol_id}
    return body


async def _ensure(client: httpx.AsyncClient, path: str, payload: JsonDict) -> str:
    resp = await client.get(path, params={"limit": 200})
    resp.raise_for_status()
    for item in resp.json()["items"]:
        if item["name"] == payload["name"]:
            return str(item["id"])
    created = await client.post(path, json=payload)
    created.raise_for_status()
    return str(created.json()["id"])


async def hw_explicit_model(client: httpx.AsyncClient) -> str:
    return await _ensure(
        client,
        "/v1/swaption-models",
        {
            "name": f"{BENCH_PREFIX} · HW lattice explicit (synthetic a 3%, sigma 1%)",
            "kind": "HullWhiteLattice",
            "payload": {
                "param_mode": "Explicit",
                "hw_a": 0.03,
                "hw_sigma": 0.01,
                "lattice_steps": 50,
            },
        },
    )


async def hw_calibrated_model(client: httpx.AsyncClient, m: MarketIds) -> tuple[str, str]:
    """A HW model calibrated to a basket on a synthetic smile cube.

    The cube carries ``swap_index_id`` so the pricing path registers
    ``EUR_SWAP_6M`` (only cube / SABR surfaces do); see the report's gap list.
    """

    base = {
        "reference_date": AS_OF.isoformat(),
        "calendar": "TARGET",
        "business_day_convention": "ModifiedFollowing",
        "day_counter": "Actual365Fixed",
        "volatility_type": "Lognormal",
        "shape": "SmileCube3D",
    }
    years = [{"n": n, "unit": "Years"} for n in (1, 2, 5)]
    tenors = [{"n": n, "unit": "Years"} for n in (5, 10)]
    values: list[float] = []
    for i in range(3):
        for j in range(2):
            atm = 0.20 + 0.01 * i - 0.005 * j
            values += [atm + 0.02, atm, atm + 0.01]
    vol_id = await _ensure(
        client,
        "/v1/vol-surfaces",
        {
            "name": f"{BENCH_PREFIX} · EUR smile cube (synthetic, HW basket)",
            "kind": "SwaptionVolSpec",
            "payload": {
                "swap_index_id": "EUR_SWAP_6M",
                "payload_type": "SwaptionVolSmileCubeSpec",
                "payload": {
                    "base": base,
                    "expiries": years,
                    "tenors": tenors,
                    "strikes": [-0.01, 0.0, 0.01],
                    "strike_kind": "SpreadFromATM",
                    "vols": {"n_1": 3, "n_2": 2, "n_3": 3, "values": values},
                },
            },
        },
    )
    five = {"n": 5, "unit": "Years"}
    model_id = await _ensure(
        client,
        "/v1/swaption-models",
        {
            "name": f"{BENCH_PREFIX} · HW calibrated to a basket (synthetic cube)",
            "kind": "HullWhiteLattice",
            "payload": {
                "param_mode": "Calibrate",
                "lattice_steps": 50,
                "hw_calibration": {
                    "swaption_vol_id": vol_id,
                    "discount_curve_id": m.eur_disc,
                    "forwarding_curve_id": m.eur_fwd,
                    "swap_index_id": "EUR_SWAP_6M",
                    "expiries": years,
                    "tenors": [five, five, five],
                },
            },
        },
    )
    return model_id, vol_id


async def hw_calibrated_flat_model(client: httpx.AsyncClient, m: MarketIds) -> str:
    """A HW model calibrated to a basket on the example flat normal-vol surface."""

    years = [{"n": n, "unit": "Years"} for n in (1, 2, 5)]
    five = {"n": 5, "unit": "Years"}
    return await _ensure(
        client,
        "/v1/swaption-models",
        {
            "name": f"{BENCH_PREFIX} · HW calibrated to a basket (flat normal vol)",
            "kind": "HullWhiteLattice",
            "payload": {
                "param_mode": "Calibrate",
                "lattice_steps": 50,
                "hw_calibration": {
                    "swaption_vol_id": m.vol_swaption,
                    "discount_curve_id": m.eur_disc,
                    "forwarding_curve_id": m.eur_fwd,
                    "swap_index_id": "EUR_SWAP_6M",
                    "expiries": years,
                    "tenors": [five, five, five],
                },
            },
        },
    )


def plan_vanilla(size: int, rng: random.Random, m: MarketIds) -> list[tuple[str, JsonDict]]:
    counts = {
        "swap_ir": round(size * 0.6),
        "bonds_fixed": round(size * 0.2),
        "cds": round(size * 0.1),
    }
    counts["swaption"] = size - sum(counts.values())
    makers = {"swap_ir": swap_ir, "bonds_fixed": bond_fixed, "cds": cds, "swaption": swaption}
    out: list[tuple[str, JsonDict]] = []
    for product, n in counts.items():
        out.extend((product, makers[product](rng, m)) for _ in range(n))
    return out


async def write_book(
    client: httpx.AsyncClient,
    name: str,
    trades: list[tuple[str, JsonDict]],
    concurrency: int,
) -> list[dict[str, str]]:
    sem = asyncio.Semaphore(concurrency)
    out: list[dict[str, str] | None] = [None] * len(trades)

    async def one(i: int, product: str, body: JsonDict) -> None:
        trade_name = f"{BENCH_PREFIX}-{name}-{product}-{i:05d}"
        async with sem:
            resp = await client.post(
                PRODUCT_PATHS[product], json={"name": trade_name, "request": body}
            )
        if resp.status_code == httpx.codes.CONFLICT:
            raise RuntimeError(f"{trade_name} exists: books are written once per stack")
        resp.raise_for_status()
        out[i] = {"product": product, "id": str(resp.json()["id"]), "name": trade_name}

    await asyncio.gather(*(one(i, p, b) for i, (p, b) in enumerate(trades)))
    return [row for row in out if row is not None]


async def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--size", type=int, default=10_000)
    parser.add_argument(
        "--kind",
        choices=["vanilla", "hw-bermudan", "hw-calibrated", "hw-calibrated-flat"],
        default="vanilla",
    )
    parser.add_argument("--seed", type=int, default=20261120)
    parser.add_argument("--concurrency", type=int, default=16)
    args = parser.parse_args(argv)

    cfg = stack_config()
    name = str(args.size) if args.kind == "vanilla" else f"{args.kind}-{args.size}"
    rng = random.Random(args.seed + args.size)  # noqa: S311 - synthetic book, not crypto
    async with httpx.AsyncClient(base_url=cfg.orch_url, timeout=60.0) as client:
        m = await lookup_market_ids(client)
        extra: dict[str, Any] = {}
        if args.kind == "vanilla":
            trades = plan_vanilla(args.size, rng, m)
        elif args.kind == "hw-bermudan":
            model_id = await hw_explicit_model(client)
            extra["model_id"] = model_id
            trades = [
                ("swaption", swaption_hw_bermudan(rng, m, model_id)) for _ in range(args.size)
            ]
        elif args.kind == "hw-calibrated-flat":
            model_id = await hw_calibrated_flat_model(client, m)
            extra.update(model_id=model_id, vol_id=m.vol_swaption)
            trades = [
                ("swaption", swaption_hw_calibrated(rng, m, model_id, m.vol_swaption))
                for _ in range(args.size)
            ]
        else:
            model_id, vol_id = await hw_calibrated_model(client, m)
            extra.update(model_id=model_id, vol_id=vol_id)
            trades = [
                ("swaption", swaption_hw_calibrated(rng, m, model_id, vol_id))
                for _ in range(args.size)
            ]
        started = time.monotonic()
        rows = await write_book(client, name, trades, args.concurrency)
        elapsed = time.monotonic() - started

    BOOK_DIR.mkdir(parents=True, exist_ok=True)
    path = book_path(name)
    path.write_text(
        json.dumps(
            {
                "name": name,
                "kind": args.kind,
                "size": args.size,
                "seed": args.seed,
                "as_of": AS_OF.isoformat(),
                "write_seconds": round(elapsed, 3),
                **extra,
                "trades": rows,
            },
            indent=1,
        ),
        encoding="utf-8",
    )
    by_product: dict[str, int] = {}
    for row in rows:
        by_product[row["product"]] = by_product.get(row["product"], 0) + 1
    print(f"wrote {len(rows)} trades in {elapsed:.1f} s -> {path} {by_product}")


if __name__ == "__main__":
    asyncio.run(main())
