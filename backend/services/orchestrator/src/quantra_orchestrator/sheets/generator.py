# ruff: noqa: PLR2004, S311 - price-band / tick literals; random.Random is a seeded generator, not crypto
"""Generate SYNTHETIC option sheets (no market data, licence-free).

Runs inside the orchestrator (``POST /v1/option-sheets/generate``), for the
catalogue's synthetic sheets (:mod:`quantra_orchestrator.sheets.bundled`) and
from ``backend/tools/make_synthetic_sheet.py`` (writes sheets to files). QuantLib-python is
an OPTIONAL dependency (orchestrator extra ``sheets``); it is imported lazily
so the module loads without it, and :func:`generate` raises
:class:`GeneratorUnavailableError` when it is absent.

This module deliberately imports nothing from ``quantra_orchestrator`` so the
script can load it by file path with a plain python that has QuantLib.

Layers (``data/option_sheets/README.md`` has the table of the catalogue sheets):

1. Shape: a market model with fixed textbook parameters, priced analytically on
   a flat q and either the profile's flat r (the catalogue sheets) or the
   discount factors of a curve entity (the service: ``discount_curve_id``,
   :class:`DiscountNodes`; continuous, Actual365Fixed): Heston (calm) with QuantLib's
   AnalyticHestonEngine, Bates = Heston + lognormal jumps (stressed) with
   BatesEngine. The out-of-the-money side is priced by the model, the other
   side by put-call parity. The TRUE (noise-free) prices go to ``*.truth.json``.
2. Listing: per index profile, expiries on the US (NYSE) calendar (dailies,
   Fridays, monthly / quarterly / December third Fridays), strike spacing per
   maturity bucket, strikes over ln(K/F) in [-k_put, +k_call] * sigma * sqrt(T);
   both sides quoted at every strike (as index options are listed; the
   in-the-money side outside the at-the-money band takes the at-the-money
   bucket's spreads), or, for a profile with ``otm_only``, both sides for
   |ln(K/F)| <= max(0.05, 0.5 sigma sqrt(T)) and the out-of-the-money side only
   beyond.
3. Observation: per (ln(K/F) bin x days-to-expiry bin) the spread, zero-bid,
   unquoted, volume and open-interest distributions of
   :func:`observation_parameters`: hand-set, invented values (see there), not
   measured on any market data.
4. Synthesis per quote: implied vol + small noise (0.1 vol pt at the money, x3
   in the wings, 3-strike moving average so neighbours correlate) -> mid;
   half-spread = bucket median x lognormal(bucket dispersion), floored, bid
   rounded down / ask up to the tick; bid = 0 / side unquoted with the bucket
   probabilities; volume / OI lognormal draws. ``random.Random(seed)`` per
   sheet, so every sheet is reproducible.
5. Output: the engine converter shape ``{as_of_date, spot, sheet}`` plus a
   ``_provenance`` block.

QuantLib is not thread-safe (global evaluation date): callers in a threaded
context must serialise :func:`build` (the route holds a per-process semaphore
of 1).
"""

from __future__ import annotations

import json
import math
import random
from dataclasses import dataclass, field
from datetime import date, timedelta
from functools import lru_cache
from typing import Any, Final

VERSION: Final[str] = "3.0"
SCRIPT_LABEL: Final[str] = f"backend/tools/make_synthetic_sheet.py v{VERSION}"
SERVICE_LABEL: Final[str] = f"quantra_orchestrator.sheets.generator v{VERSION}"
DEFAULT_AS_OF: Final[date] = date(2025, 6, 16)  # a Monday; the catalogue sheets' date
ATM_BAND = 0.05  # both sides quoted for |ln(K/F)| <= max(ATM_BAND, 0.5 sigma sqrt(T))
NOISE_ATM = 0.001  # 0.1 vol point
NOISE_WING_MULT = 3.0
K_EDGES = (-0.20, -0.05, 0.05, 0.20)
K_LABELS = ("put_wing", "put_near", "atm", "call_near", "call_wing")
D_EDGES = (8, 61, 366)
D_LABELS = ("d1_7", "d8_60", "d61_365", "d366_plus")
DEFECTS_SEED: Final[int] = 999
STRESSED_SPREAD_MULT: Final[float] = 2.0


@dataclass(frozen=True)
class DiscountNodes:
    """Discount factors of a curve entity on a daily grid from its reference date.

    The service passes the DFs the engine returned for the sheet's
    ``discount_curve_id`` (``sheets.curve_dfs``): every expiry is a node, so the
    per-expiry zero rate ``-ln DF(T) / t`` (t = days / 365, the generator's
    Actual365Fixed time) reproduces the curve's DF exactly.
    """

    reference_date: date
    discount_factors: tuple[float, ...]  # index = days after reference_date
    label: dict[str, Any] = field(default_factory=dict)  # provenance (curve id / name)

    def df(self, d: date) -> float:
        i = (d - self.reference_date).days
        if i < 0 or i >= len(self.discount_factors):
            msg = f"{d.isoformat()} is outside the curve grid"
            raise KeyError(msg)
        return self.discount_factors[i]

    @property
    def horizon(self) -> date:
        return self.reference_date + timedelta(days=len(self.discount_factors) - 1)


@dataclass(frozen=True)
class Rates:
    """The rates a sheet is priced on: flat ``r`` (profile) or a curve's DFs, flat ``q``."""

    as_of: date
    q: float
    flat_r: float | None = None
    nodes: DiscountNodes | None = None

    def r(self, expiry: date) -> float:
        """The continuous Actual365Fixed zero rate to ``expiry``."""

        if self.nodes is None:
            assert self.flat_r is not None
            return self.flat_r
        t = (expiry - self.as_of).days / 365.0
        return -math.log(self.nodes.df(expiry)) / t


class GeneratorUnavailableError(RuntimeError):
    """QuantLib-python is not installed (orchestrator extra ``sheets``)."""


def _ql() -> Any:  # noqa: ANN401 - the QuantLib module
    try:
        import QuantLib as ql  # type: ignore[import-not-found, import-untyped, unused-ignore]  # noqa: PLC0415
    except ImportError as exc:  # pragma: no cover - exercised by monkeypatch in tests
        msg = (
            "QuantLib-python is not installed in this service (install the orchestrator "
            "extra `sheets`)"
        )
        raise GeneratorUnavailableError(msg) from exc
    return ql


def quantlib_available() -> bool:
    try:
        _ql()
    except GeneratorUnavailableError:
        return False
    return True


@dataclass(frozen=True)
class Listing:
    daily_weeks: int = 0  # every business day for N weeks
    friday_months: int = 0  # every Friday up to M months
    monthly_years: float = 0.0  # third Fridays up to Y years
    quarterly_years: float = 0.0  # Mar/Jun/Sep/Dec third Fridays up to Y years
    december_years: float = 0.0  # December third Fridays up to Y years
    spacing: tuple[tuple[float, float], ...] = ()  # (T upper bound, strike step)
    k_put: float = 5.0  # strikes down to ln(K/F) = -k_put * sigma * sqrt(T)
    k_call: float = 3.0
    min_half_width: float = 0.03  # at least +/- 3 % around the forward
    otm_only: bool = False  # quote only the OTM side beyond the at-the-money band


@dataclass(frozen=True)
class Profile:
    name: str
    imitates: str
    spot: float
    r: float
    q: float
    sigma_ref: float  # strike-range width only
    listing: Listing
    stats: str
    calm_regime: str  # the regime of the profile's calm sheet
    filter: dict[str, Any] | None = None  # quote filter the sheet needs (workbench prefill)


# Textbook regimes. Calm: equity-index Heston (v0 below theta, strong negative
# spot-vol correlation, vol of vol 0.4) - the values used throughout the Heston
# calibration literature for SPX-like smiles. Stressed: high current variance
# above its mean, faster reversion, vol of vol 0.8, rho -0.8, plus Merton jumps
# (0.5 a year, mean log jump -10 %, sd 15 %) - a sell-off regime.
REGIMES: dict[str, dict[str, float]] = {
    "calm": {"v0": 0.03, "theta": 0.04, "kappa": 1.5, "sigma": 0.4, "rho": -0.7},
    "stressed": {
        "v0": 0.12, "theta": 0.06, "kappa": 2.0, "sigma": 0.8, "rho": -0.8,
        "lambda": 0.5, "nu": -0.1, "delta": 0.15,
    },
    # NDX-like: higher level of vol, slightly less skew.
    "calm_high": {"v0": 0.05, "theta": 0.06, "kappa": 1.5, "sigma": 0.5, "rho": -0.65},
    # RUT-like: small caps, high vol, less negative correlation.
    "calm_small": {"v0": 0.045, "theta": 0.05, "kappa": 1.8, "sigma": 0.5, "rho": -0.6},
}  # fmt: skip

PROFILES: dict[str, Profile] = {
    "index_a": Profile(
        "index_a", "SPX-like: dailies 6 w, Fridays 6 m, monthlies 2 y, quarterlies + Decembers 5 y",
        5000.0, 0.04, 0.013, 0.18,
        Listing(daily_weeks=6, friday_months=6, monthly_years=2, quarterly_years=5,
                december_years=5,
                spacing=((0.1, 5), (0.5, 25), (1.0, 50), (99, 100)), k_put=5, k_call=3),
        "index_a", "calm",
    ),
    "index_b": Profile(
        "index_b",
        "NDX-like: dailies 1 w, Fridays 3 m, monthlies 2 y, quarterlies 3 y, Decembers 4 y; "
        "wide spreads",
        20000.0, 0.04, 0.007, 0.24,
        Listing(daily_weeks=1, friday_months=3, monthly_years=2, quarterly_years=3,
                december_years=4,
                spacing=((0.05, 50), (1.0, 100), (99, 250)), k_put=4.5, k_call=3),
        "index_b", "calm_high", {"max_relative_spread": 0.15},
    ),
    "index_c": Profile(
        "index_c", "RUT-like: Fridays 3 m, monthlies 2 y, quarterlies 3 y",
        2500.0, 0.04, 0.015, 0.22,
        Listing(friday_months=3, monthly_years=2, quarterly_years=3,
                spacing=((0.1, 5), (0.5, 10), (1.0, 25), (99, 50)), k_put=4, k_call=2.5),
        "index_c", "calm_small",
    ),
}  # fmt: skip


@dataclass(frozen=True)
class SheetSpec:
    name: str
    profile: str
    regime: str
    seed: int
    spread_mult: float = 1.0
    broken: bool = False


#: The catalogue's synthetic sheets (``data/option_sheets/index.json``).
SHEETS: tuple[SheetSpec, ...] = (
    SheetSpec("synthetic_index_a_calm", "index_a", "calm", 101),
    # Stressed: spreads 2x the calm parameters (a sell-off widens markets).
    SheetSpec("synthetic_index_a_stressed", "index_a", "stressed", 102, spread_mult=2.0),
    SheetSpec("synthetic_index_b", "index_b", "calm_high", 201),
    SheetSpec("synthetic_index_c", "index_c", "calm_small", 301),
    SheetSpec("synthetic_broken", "index_a", "calm", 101, broken=True),
)


def spec_for(profile: str, regime: str, seed: int, *, defects: bool = False) -> SheetSpec:
    """The sheet spec of a (profile, ``calm`` | ``stressed``) request.

    ``calm`` = the profile's own calm regime (``calm`` / ``calm_high`` /
    ``calm_small``); ``stressed`` = the Bates sell-off regime with spreads
    x2 (the Index A stressed recipe), for every profile. With the catalogue
    seeds this reproduces the catalogue sheets exactly (index_a calm 101,
    stressed 102, index_b calm 201, index_c calm 301, index_a calm 101 +
    defects).
    """

    if profile not in PROFILES:
        msg = f"unknown profile {profile!r} (one of {sorted(PROFILES)})"
        raise ValueError(msg)
    prof = PROFILES[profile]
    suffix = "_defects" if defects else ""
    name = f"synthetic_{profile}_{regime}_{seed}{suffix}"
    if regime == "calm":
        return SheetSpec(name, profile, prof.calm_regime, seed, broken=defects)
    if regime == "stressed":
        return SheetSpec(
            name, profile, "stressed", seed, spread_mult=STRESSED_SPREAD_MULT, broken=defects
        )
    msg = f"unknown regime {regime!r} (calm or stressed)"
    raise ValueError(msg)


# ── calendar / listing ──────────────────────────────────────────────────────


class _Cal:
    """The NYSE calendar helpers (QuantLib bound at first use)."""

    def __init__(self, ql: Any) -> None:  # noqa: ANN401
        self.ql = ql
        self.cal = ql.UnitedStates(ql.UnitedStates.NYSE)

    def qd(self, d: date) -> Any:  # noqa: ANN401
        return self.ql.Date(d.day, d.month, d.year)

    @staticmethod
    def pd(d: Any) -> date:  # noqa: ANN401
        return date(d.year(), d.month(), d.dayOfMonth())

    def bd_preceding(self, d: date) -> date:
        return self.pd(self.cal.adjust(self.qd(d), self.ql.Preceding))

    def is_business_day(self, d: date) -> bool:
        return bool(self.cal.isBusinessDay(self.qd(d)))


def _third_friday(y: int, m: int) -> date:
    d = date(y, m, 15)
    return d + timedelta(days=(4 - d.weekday()) % 7)


def _add_months(d: date, months: float) -> date:
    return d + timedelta(days=round(months * 365.25 / 12))


def expiries(lst: Listing, as_of: date, cal: _Cal) -> list[date]:
    out: set[date] = set()
    d = as_of + timedelta(days=1)
    while d <= as_of + timedelta(weeks=lst.daily_weeks):
        if cal.is_business_day(d):
            out.add(d)
        d += timedelta(days=1)
    d = as_of + timedelta(days=(4 - as_of.weekday()) % 7 or 7)
    while d <= _add_months(as_of, lst.friday_months):
        out.add(cal.bd_preceding(d))
        d += timedelta(weeks=1)
    for years, months in (
        (lst.monthly_years, range(1, 13)),
        (lst.quarterly_years, (3, 6, 9, 12)),
        (lst.december_years, (12,)),
    ):
        end = _add_months(as_of, years * 12)
        for y in range(as_of.year, end.year + 1):
            for m in months:
                e = cal.bd_preceding(_third_friday(y, m))
                if as_of < e <= end:
                    out.add(e)
    return sorted(out)


def listing_horizon(profile: str, as_of: date) -> date:
    """The last date a profile can list from ``as_of`` (the DF grid must reach it)."""

    lst = PROFILES[profile].listing
    years = max(lst.monthly_years, lst.quarterly_years, lst.december_years)
    months = max(years * 12, float(lst.friday_months), lst.daily_weeks * 7 * 12 / 365.25)
    return _add_months(as_of, months) + timedelta(days=7)


def _spacing(lst: Listing, t: float) -> float:
    for bound, step in lst.spacing:
        if t <= bound:
            return step
    return lst.spacing[-1][1]


# ── pricing ─────────────────────────────────────────────────────────────────


def _ncdf(x: float) -> float:
    return 0.5 * math.erfc(-x / math.sqrt(2.0))


def bs(call: bool, s: float, k: float, t: float, r: float, *, q: float, vol: float) -> float:
    fwd = s * math.exp((r - q) * t)
    df = math.exp(-r * t)
    sd = vol * math.sqrt(t)
    d1 = math.log(fwd / k) / sd + 0.5 * sd
    d2 = d1 - sd
    if call:
        return df * (fwd * _ncdf(d1) - k * _ncdf(d2))
    return df * (k * _ncdf(-d2) - fwd * _ncdf(-d1))


def implied_vol(
    price: float,
    call: bool,
    s: float,
    k: float,
    t: float,
    *,
    r: float,
    q: float,
) -> float | None:
    lo, hi = 1e-4, 4.0
    if not bs(call, s, k, t, r, q=q, vol=lo) < price < bs(call, s, k, t, r, q=q, vol=hi):
        return None
    for _ in range(80):
        mid = 0.5 * (lo + hi)
        if bs(call, s, k, t, r, q=q, vol=mid) < price:
            lo = mid
        else:
            hi = mid
    return 0.5 * (lo + hi)


class Model:
    def __init__(self, prof: Profile, regime: dict[str, float], rates: Rates, cal: _Cal) -> None:
        ql = cal.ql
        self.ql = ql
        self.cal = cal
        self.today = cal.qd(rates.as_of)
        ql.Settings.instance().evaluationDate = self.today
        dc = ql.Actual365Fixed()
        if rates.nodes is None:
            rts = ql.YieldTermStructureHandle(ql.FlatForward(self.today, rates.flat_r, dc))
        else:
            # The curve's own DFs on every calendar day: exact at each expiry.
            nodes = rates.nodes
            dates = [
                cal.qd(nodes.reference_date + timedelta(days=i))
                for i in range(len(nodes.discount_factors))
            ]
            curve = ql.DiscountCurve(dates, list(nodes.discount_factors), dc)
            rts = ql.YieldTermStructureHandle(curve)
        qts = ql.YieldTermStructureHandle(ql.FlatForward(self.today, rates.q, dc))
        s0 = ql.QuoteHandle(ql.SimpleQuote(prof.spot))
        p = regime
        if "lambda" in p:
            proc = ql.BatesProcess(
                rts, qts, s0, p["v0"], p["kappa"], p["theta"], p["sigma"], p["rho"],
                p["lambda"], p["nu"], p["delta"],
            )  # fmt: skip
            self.engine = ql.BatesEngine(ql.BatesModel(proc))
        else:
            proc = ql.HestonProcess(
                rts, qts, s0, p["v0"], p["kappa"], p["theta"], p["sigma"], p["rho"]
            )
            self.engine = ql.AnalyticHestonEngine(ql.HestonModel(proc))

    def price(self, call: bool, k: float, expiry: date) -> float:
        ql = self.ql
        opt = ql.EuropeanOption(
            ql.PlainVanillaPayoff(ql.Option.Call if call else ql.Option.Put, k),
            ql.EuropeanExercise(self.cal.qd(expiry)),
        )
        opt.setPricingEngine(self.engine)
        return max(float(opt.NPV()), 0.0)


# ── observation layer ───────────────────────────────────────────────────────


def _bin(x: float, edges: tuple[float, ...], labels: tuple[str, ...]) -> str:
    for e, lab in zip(edges, labels, strict=False):
        if x < e:
            return lab
    return labels[-1]


class Observation:
    def __init__(self, stats: dict[str, Any], mult: float) -> None:
        self.s = stats
        self.mult = mult

    def bucket(self, lm: float, days: int) -> dict[str, Any]:
        kb = _bin(lm, K_EDGES, K_LABELS)
        db = _bin(days, D_EDGES, D_LABELS)
        buckets: dict[str, Any] = self.s["buckets"]
        # Exact bucket, else the same moneyness at the nearest maturity, else atm.
        order = sorted(D_LABELS, key=lambda d: abs(D_LABELS.index(d) - D_LABELS.index(db)))
        for kk in (kb, "atm"):
            for dd in order:
                b = buckets.get(f"{kk}|{dd}")
                if b is not None and b["rel_half_spread_med"] is not None:
                    merged = dict(b)
                    exact = buckets.get(f"{kb}|{db}")
                    if exact is not None:  # zero-bid / volume stats exist even w/o spreads
                        for key in ("p_bid_zero", "p_unquoted"):
                            merged[key] = exact[key]
                    return merged
        msg = f"no stats bucket for {kb}|{db}"
        raise KeyError(msg)

    def tick(self, px: float) -> float:
        return float(self.s["tick_below_3"] if px < 3 else self.s["tick_at_or_above_3"])

    def floor(self, px: float) -> float:
        return float(
            self.s["spread_floor_below_3"] if px < 3 else self.s["spread_floor_at_or_above_3"]
        )

    def quote(self, mid: float, b: dict[str, Any], rng: random.Random) -> tuple[float, float]:
        tick = self.tick(mid)
        if mid < tick / 2:
            return 0.0, tick  # listed, worthless: 0 bid, one-tick offer
        rel = b["rel_half_spread_med"] * math.exp(
            (b["rel_half_spread_disp"] or 0.0) * rng.gauss(0.0, 1.0)
        )
        half = max(rel * mid * self.mult, self.floor(mid) / 2)
        bid = math.floor((mid - half) / tick + 1e-9) * tick
        ask = math.ceil((mid + half) / tick - 1e-9) * tick
        if ask <= bid:
            ask = bid + tick
        return max(round(bid, 2), 0.0), round(ask, 2)

    @staticmethod
    def lognormal_count(med: float, iqr: float, rng: random.Random) -> float:
        sd = iqr / 1.349
        x = min(rng.gauss(med, sd), med + 2.0 * sd)  # no absurd tail draws
        return float(round(math.expm1(max(x, 0.0))))


# ── sheet synthesis ─────────────────────────────────────────────────────────


@dataclass
class Line:
    expiry: date
    strike: float
    t: float
    lm: float
    true_vol: float
    true_call: float
    true_put: float
    sides: tuple[str, ...]
    r: float = 0.0  # zero rate to the expiry (continuous, Actual365Fixed)
    vol: float = 0.0  # noisy
    quote: dict[str, Any] = field(default_factory=dict)


def _strikes(prof: Profile, t: float, fwd: float) -> list[float]:
    lst = prof.listing
    sd = prof.sigma_ref * math.sqrt(t)
    lo = fwd * math.exp(-max(lst.k_put * sd, lst.min_half_width))
    hi = fwd * math.exp(max(lst.k_call * sd, lst.min_half_width))
    step = _spacing(lst, t)
    k = math.ceil(lo / step) * step
    out = []
    while k <= hi:
        out.append(float(k))
        k += step
    return out


def build_lines(prof: Profile, model: Model, rates: Rates) -> list[Line]:
    as_of = rates.as_of
    q = rates.q
    lines: list[Line] = []
    for e in expiries(prof.listing, as_of, model.cal):
        t = (e - as_of).days / 365.0
        r = rates.r(e)
        fwd = prof.spot * math.exp((r - q) * t)
        disc = prof.spot * math.exp(-q * t)
        dk = math.exp(-r * t)
        for k in _strikes(prof, t, fwd):
            lm = math.log(k / fwd)
            otm_call = k >= fwd
            px = model.price(otm_call, k, e)
            vol = implied_vol(px, otm_call, prof.spot, k, t, r=r, q=q)
            if vol is None:
                continue  # model price below what Black can represent: not listed
            call = px if otm_call else px + disc - k * dk
            put = px if not otm_call else px - disc + k * dk
            band = max(ATM_BAND, 0.5 * prof.sigma_ref * math.sqrt(t))
            if not prof.listing.otm_only or abs(lm) <= band:
                sides: tuple[str, ...] = ("call", "put")
            else:
                sides = ("call",) if otm_call else ("put",)
            lines.append(Line(e, k, t, lm, vol, call, max(put, 0.0), sides, r=r))
    return lines


def add_noise(lines: list[Line], rng: random.Random) -> None:
    by_exp: dict[date, list[Line]] = {}
    for ln in lines:
        by_exp.setdefault(ln.expiry, []).append(ln)
    for group in by_exp.values():
        z = [rng.gauss(0.0, 1.0) for _ in group]
        for i, ln in enumerate(group):
            nb = z[max(i - 1, 0) : i + 2]
            smooth = sum(nb) / math.sqrt(len(nb))  # unit variance, neighbours share draws
            d = abs(ln.lm) / max(ln.true_vol * math.sqrt(ln.t), 1e-6)
            amp = NOISE_ATM * (1.0 + (NOISE_WING_MULT - 1.0) * min(d / 3.0, 1.0))
            ln.vol = max(ln.true_vol + amp * smooth, 0.01)


def quote_lines(
    lines: list[Line], prof: Profile, obs: Observation, rng: random.Random, rates: Rates
) -> None:
    as_of = rates.as_of
    for ln in lines:
        days = (ln.expiry - as_of).days
        b_otm = obs.bucket(ln.lm, days)
        b_atm = obs.bucket(0.0, days)
        q: dict[str, Any] = {"expiry": ln.expiry.isoformat(), "strike": ln.strike}
        for side in ln.sides:
            itm = (side == "call") != (ln.lm >= 0)
            b = b_atm if itm and abs(ln.lm) > ATM_BAND else b_otm
            mid = bs(side == "call", prof.spot, ln.strike, ln.t, ln.r, q=rates.q, vol=ln.vol)
            if rng.random() < (b["p_unquoted"] or 0.0):
                continue
            bid, ask = obs.quote(mid, b, rng)
            if rng.random() < (b["p_bid_zero"] or 0.0):
                bid = 0.0
            q[f"{side}_bid"] = bid
            q[f"{side}_ask"] = ask
            q[f"{side}_volume"] = obs.lognormal_count(b["log_volume_med"], b["log_volume_iqr"], rng)
            q[f"{side}_open_interest"] = obs.lognormal_count(b["log_oi_med"], b["log_oi_iqr"], rng)
        ln.quote = q


def inject_defects(
    lines: list[Line], prof: Profile, obs: Observation, rng: random.Random, rates: Rates
) -> dict[str, Any]:
    """Broken sheet: crossed quotes, one calendar-violating expiry, stale lines."""

    # 1. Calendar violation: the expiry nearest 6 months re-quoted at 0.7 x vol
    #    (total variance 0.49 x: below the expiry before it).
    as_of = rates.as_of
    exps = sorted({ln.expiry for ln in lines})
    bad = min(exps, key=lambda e: abs((e - as_of).days - 182))
    for ln in lines:
        if ln.expiry == bad:
            ln.vol *= 0.7
    quote_lines([ln for ln in lines if ln.expiry == bad], prof, obs, rng, rates)
    # 2. Stale lines: 6 lines of the third expiry priced off a spot 2 % lower
    #    (an old snapshot): put-call parity no longer holds on them.
    third = exps[2]
    cand = [
        ln for ln in lines if ln.expiry == third and len(ln.sides) == 2 and abs(ln.lm) <= ATM_BAND
    ]
    stale = rng.sample(cand, min(6, len(cand)))
    for ln in stale:
        for side in ln.sides:
            mid = bs(side == "call", prof.spot * 0.98, ln.strike, ln.t, ln.r, q=rates.q, vol=ln.vol)
            bid, ask = obs.quote(mid, obs.bucket(ln.lm, (ln.expiry - as_of).days), rng)
            ln.quote[f"{side}_bid"], ln.quote[f"{side}_ask"] = bid, ask
    # 3. Crossed quotes: 20 sides (outside the bad / stale lines) with bid > ask.
    pool = [
        (ln, s)
        for ln in lines
        if ln.expiry not in (bad, third)
        for s in ("call", "put")
        if ln.quote.get(f"{s}_bid", 0) > 0 and ln.quote.get(f"{s}_ask", 0) > 0
    ]
    crossed = rng.sample(pool, min(20, len(pool)))
    for ln, s in crossed:
        b, a = ln.quote[f"{s}_bid"], ln.quote[f"{s}_ask"]
        ln.quote[f"{s}_bid"], ln.quote[f"{s}_ask"] = a, b
    return {
        "calendar_violation": {"expiry": bad.isoformat(), "vol_scale": 0.7},
        "stale": [
            {"expiry": ln.expiry.isoformat(), "strike": ln.strike, "spot_used": prof.spot * 0.98}
            for ln in sorted(stale, key=lambda x: x.strike)
        ],
        "crossed": [
            {"expiry": ln.expiry.isoformat(), "strike": ln.strike, "side": s}
            for ln, s in sorted(crossed, key=lambda x: (x[0].expiry, x[0].strike, x[1]))
        ],
    }


# ── observation parameters (hand-set) ────────────────────────────────────────
#
# Invented, plausible values for how a listed index option market looks; they
# are NOT derived from any data file. Shapes follow what any options trader
# expects: spreads are tightest at the money for liquid mid-dated expiries,
# widest in relative terms for cheap far out-of-the-money options and for
# the shortest expiries; deep out-of-the-money short-dated options often have
# no bid; volume concentrates at the money in short expiries, open interest
# builds up over a contract's life.
#
# Relative half-spread = (ask - bid) / 2 / mid; the drawn value is the
# median times exp(dispersion x N(0, 1)), then floored (a minimum quoted
# width) and rounded outward to the tick.
_ATM_REL_HALF_SPREAD: Final[dict[str, float]] = {
    "d1_7": 0.020,
    "d8_60": 0.008,
    "d61_365": 0.004,
    "d366_plus": 0.006,
}
#: Multiplier of the at-the-money relative half-spread per moneyness bin.
_WING_SPREAD_MULT: Final[dict[str, float]] = {
    "put_wing": 4.0,
    "put_near": 1.6,
    "atm": 1.0,
    "call_near": 1.8,
    "call_wing": 5.0,
}
_SPREAD_DISPERSION: Final[dict[str, float]] = {
    "put_wing": 0.6,
    "put_near": 0.5,
    "atm": 0.4,
    "call_near": 0.5,
    "call_wing": 0.6,
}
#: Probability that a side has a zero bid, wings only, by maturity bin.
_P_BID_ZERO_WING: Final[dict[str, dict[str, float]]] = {
    "put_wing": {"d1_7": 0.05, "d8_60": 0.02, "d61_365": 0.0, "d366_plus": 0.0},
    "call_wing": {"d1_7": 0.15, "d8_60": 0.08, "d61_365": 0.02, "d366_plus": 0.02},
}
#: Probability that a listed side carries no quote at all (wings only).
_P_UNQUOTED_WING: Final[float] = 0.03
#: ln(1 + daily volume) median at the money by maturity bin; wings lower.
_LOG_VOLUME_ATM: Final[dict[str, float]] = {
    "d1_7": 4.5,
    "d8_60": 3.5,
    "d61_365": 1.5,
    "d366_plus": 0.5,
}
#: ln(1 + open interest) median at the money by maturity bin; wings lower.
_LOG_OI_ATM: Final[dict[str, float]] = {
    "d1_7": 4.0,
    "d8_60": 5.0,
    "d61_365": 4.5,
    "d366_plus": 3.5,
}
_LOG_COUNT_WING_SHIFT: Final[dict[str, float]] = {
    "put_wing": -1.5,
    "put_near": -0.5,
    "atm": 0.0,
    "call_near": -0.5,
    "call_wing": -1.5,
}
_LOG_VOLUME_IQR: Final[float] = 2.0
_LOG_OI_IQR: Final[float] = 2.5


@dataclass(frozen=True)
class Liquidity:
    """How liquid one index profile's market is, relative to Index A."""

    spread_scale: float  # x the relative half-spreads
    bid_zero_scale: float  # x the zero-bid probabilities
    log_count_shift: float  # added to the ln(1 + volume / open interest) medians


#: Index A: the deep, liquid market. Index B: few market makers, wide spreads
#: (its sheets need a 15 % relative-spread filter). Index C: in between.
LIQUIDITY: Final[dict[str, Liquidity]] = {
    "index_a": Liquidity(spread_scale=1.0, bid_zero_scale=1.0, log_count_shift=0.0),
    "index_b": Liquidity(spread_scale=4.0, bid_zero_scale=1.5, log_count_shift=-2.0),
    "index_c": Liquidity(spread_scale=1.6, bid_zero_scale=1.2, log_count_shift=-1.0),
}


def _bucket_parameters(liq: Liquidity, k: str, d: str) -> dict[str, float]:
    p_zero = _P_BID_ZERO_WING.get(k, {}).get(d, 0.0) * liq.bid_zero_scale
    shift = _LOG_COUNT_WING_SHIFT[k] + liq.log_count_shift
    return {
        "rel_half_spread_med": round(
            _ATM_REL_HALF_SPREAD[d] * _WING_SPREAD_MULT[k] * liq.spread_scale, 6
        ),
        "rel_half_spread_disp": _SPREAD_DISPERSION[k],
        "p_bid_zero": round(min(p_zero, 0.5), 6),
        "p_unquoted": _P_UNQUOTED_WING if k.endswith("_wing") else 0.0,
        "log_volume_med": max(_LOG_VOLUME_ATM[d] + shift, 0.0),
        "log_volume_iqr": _LOG_VOLUME_IQR,
        "log_oi_med": max(_LOG_OI_ATM[d] + shift, 0.0),
        "log_oi_iqr": _LOG_OI_IQR,
    }


def observation_parameters() -> dict[str, Any]:
    """The observation layer of every profile (hand-set; see the constants above).

    Shape: ``{"profiles": {profile: {tick_below_3, tick_at_or_above_3,
    spread_floor_below_3, spread_floor_at_or_above_3, buckets:
    {"<moneyness>|<maturity>": {...}}}}}``. Ticks follow the common index
    option rule (0.05 below a price of 3, 0.10 at or above); the minimum
    quoted width is one tick below 3 and 0.25 above.
    """

    profiles: dict[str, Any] = {}
    for name, liq in LIQUIDITY.items():
        profiles[name] = {
            "tick_below_3": 0.05,
            "tick_at_or_above_3": 0.1,
            "spread_floor_below_3": 0.05,
            "spread_floor_at_or_above_3": 0.25,
            "buckets": {
                f"{k}|{d}": _bucket_parameters(liq, k, d) for k in K_LABELS for d in D_LABELS
            },
        }
    return {"profiles": profiles}


def build(
    spec: SheetSpec,
    stats: dict[str, Any],
    *,
    as_of: date = DEFAULT_AS_OF,
    generator_label: str = SCRIPT_LABEL,
    discount: DiscountNodes | None = None,
    dividend_yield: float | None = None,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """``(sheet document, truth document)`` of one spec. Needs QuantLib.

    Without ``discount`` the sheet is priced on the profile's flat ``r`` (the
    catalogue's synthetic sheets); with it, on the curve's DFs, dated
    at the curve's reference date (``as_of`` is then ignored). ``q`` = the
    profile's unless ``dividend_yield`` is given.
    """

    ql = _ql()
    cal = _Cal(ql)
    prof = PROFILES[spec.profile]
    regime = REGIMES[spec.regime]
    q = prof.q if dividend_yield is None else dividend_yield
    if discount is None:
        rates = Rates(as_of=as_of, q=q, flat_r=prof.r)
        rates_prov: dict[str, Any] = {
            "r": prof.r,
            "q": q,
            "compounding": "continuous",
            "day_count": "Actual365Fixed",
        }
    else:
        as_of = discount.reference_date
        last = max(expiries(prof.listing, as_of, _Cal(ql)))
        if last > discount.horizon:
            msg = (
                f"the curve grid ends {discount.horizon.isoformat()}, before the last "
                f"listed expiry {last.isoformat()}"
            )
            raise ValueError(msg)
        rates = Rates(as_of=as_of, q=q, nodes=discount)
        rates_prov = {
            "discount_curve": dict(discount.label),
            "discount": "the curve's discount factors at each expiry (engine BootstrapCurves)",
            "q": q,
            "compounding": "continuous",
            "day_count": "Actual365Fixed",
        }
    rng = random.Random(spec.seed)
    obs = Observation(stats["profiles"][prof.stats], spec.spread_mult)
    lines = build_lines(prof, Model(prof, regime, rates, cal), rates)
    add_noise(lines, rng)
    quote_lines(lines, prof, obs, rng, rates)
    defects = (
        inject_defects(lines, prof, obs, random.Random(DEFECTS_SEED), rates)
        if spec.broken
        else None
    )
    quotes = [ln.quote for ln in lines if len(ln.quote) > 2]
    uid = spec.profile.upper()
    prov: dict[str, Any] = {
        "data": "synthetic; no market data",
        "generator": generator_label,
        "imitates": prof.imitates,
        "model": "Bates (Heston + lognormal jumps), QuantLib BatesEngine"
        if "lambda" in regime
        else "Heston, QuantLib AnalyticHestonEngine",
        "regime": spec.regime,
        "parameters": regime,
        "rates": rates_prov,
        "seed": spec.seed,
        "observation_layer": "spreads, zero bids, volume and open interest drawn from the "
        "hand-set parameters of quantra_orchestrator.sheets.generator."
        f"observation_parameters (profile {prof.stats}); spread multiplier {spec.spread_mult}",
        "vol_noise": "0.1 vol pt at the money, x3 in the wings, 3-strike moving average",
        "truth": f"{spec.name}.truth.json (noise-free model prices)",
    }
    if defects is not None:
        prov["defects"] = defects
    sheet = {
        "_provenance": prov,
        "as_of_date": as_of.isoformat(),
        "spot": {"id": f"{uid}_SPOT", "kind": "Price", "value": prof.spot, "quote_type": "Curve"},
        "sheet": {
            "id": spec.name.upper(),
            "underlying_id": uid,
            "option_style": "European",
            "quotes": quotes,
        },
    }
    truth = {
        "_note": "Noise-free model prices and Black implied vols of every line of "
        f"{spec.name}.json (same expiry/strike order), before vol noise, spreads "
        "and defects. Synthetic; no market data.",
        "model": prov["model"],
        "parameters": regime,
        "spot": prof.spot,
        "rates": prov["rates"],
        "lines": [
            {
                "expiry": ln.expiry.isoformat(),
                "strike": ln.strike,
                "call": round(ln.true_call, 6),
                "put": round(ln.true_put, 6),
                "vol": round(ln.true_vol, 6),
            }
            for ln in lines
            if len(ln.quote) > 2
        ],
    }
    return sheet, truth


@dataclass(frozen=True)
class GeneratedSheet:
    """A service-generated sheet: the engine document + what the entity stores."""

    spec: SheetSpec
    document: dict[str, Any]  # {_provenance, as_of_date, spot, sheet}
    profile: Profile
    dividend_yield: float

    @property
    def filter(self) -> dict[str, Any] | None:
        return dict(self.profile.filter) if self.profile.filter else None


def generate(
    profile: str,
    regime: str,
    seed: int,
    *,
    defects: bool = False,
    stats: dict[str, Any] | None = None,
    as_of: date = DEFAULT_AS_OF,
    discount: DiscountNodes | None = None,
    dividend_yield: float | None = None,
) -> GeneratedSheet:
    """Generate one synthetic sheet in the service (no truth file). Needs QuantLib.

    The service always passes ``discount`` (the sheet's ``discount_curve_id``
    DFs); ``dividend_yield`` defaults to the profile's.
    """

    spec = spec_for(profile, regime, seed, defects=defects)
    q = PROFILES[profile].q if dividend_yield is None else dividend_yield
    doc, _truth = build(
        spec,
        stats or observation_parameters(),
        as_of=as_of,
        generator_label=SERVICE_LABEL,
        discount=discount,
        dividend_yield=q,
    )
    doc["_provenance"].pop("truth", None)  # no truth file for a service-generated sheet
    return GeneratedSheet(spec=spec, document=doc, profile=PROFILES[profile], dividend_yield=q)


@lru_cache(maxsize=8)
def catalogue_sheet(name: str) -> tuple[str, str]:
    """``dump`` text of (sheet, truth) of one catalogue sheet (:data:`SHEETS`), cached.

    Built with :func:`observation_parameters` on the profile's flat rates at
    :data:`DEFAULT_AS_OF`. Needs QuantLib.
    """

    (spec,) = [s for s in SHEETS if s.name == name]
    sheet, truth = build(spec, observation_parameters())
    return dump(sheet, ("sheet", "quotes")), dump(truth, ("lines",))


def dump(doc: dict[str, Any], array_key: tuple[str, ...]) -> str:
    """JSON with 2-space indent, one array element (quote / line) per row."""

    holder = doc
    for k in array_key[:-1]:
        holder = holder[k]
    rows = holder[array_key[-1]]
    holder[array_key[-1]] = "@@ROWS@@"
    text = json.dumps(doc, indent=2)
    holder[array_key[-1]] = rows
    pad = " " * (2 * len(array_key) + 2)
    body = "[\n" + ",\n".join(pad + json.dumps(r) for r in rows) + "\n" + pad[:-2] + "]"
    return text.replace('"@@ROWS@@"', body) + "\n"


__all__ = [
    "DEFAULT_AS_OF",
    "LIQUIDITY",
    "PROFILES",
    "REGIMES",
    "SHEETS",
    "DiscountNodes",
    "GeneratedSheet",
    "GeneratorUnavailableError",
    "Rates",
    "SheetSpec",
    "build",
    "catalogue_sheet",
    "dump",
    "generate",
    "listing_horizon",
    "observation_parameters",
    "quantlib_available",
    "spec_for",
]
