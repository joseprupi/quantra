"""P&L report arithmetic: two runs (A older, B newer) + the roll pass -> lines and summary.

Pure functions over result rows (no database, no engine); the runner step
(:mod:`quantra_orchestrator.pnl.worker`) loads the rows and writes what this
returns.

A *position value* is a result's ``npv x quantity`` in the result currency.
For each trade (matched across the runs by product kind and trade id):

* **new** (in B only): P&L = value B.
* **removed** (in A only): P&L = - value A.
* **amended** (in both, but a different priced row, trade version, quantity
  or currency): P&L = value B - value A, not explained.
* **common** (in both, unchanged): P&L = value B - value A + cash =
  carry + market, with the roll pass R (the trade on snapshot A at B's date)
  and the cash C the trade settled in (A, B] (coupons received +, paid -, from
  the cash pass): carry = R - A + C, market = B - R. A coupon paid between the
  dates leaves the value (it is in A, not in R or B); adding it back leaves
  accrual and roll-down in carry. When the roll did not price the trade
  (refused / failed / missing) the line is ``residual``: residual = B - A + C.
  With factors, factor f = R_f - R (R_f: the roll with one market object at
  its B version); cross term = market - sum of the factors.

A line whose needed value is missing (A or B refused / failed) is
``excluded``: no P&L, and its effect on the NPVs is ``unpriced`` = (value B
or 0) - (value A or 0), so that in every currency
NPV B - NPV A = P&L - cash + unpriced (the cash received left the positions'
value).

Conversion to the reporting currency uses one FX table (snapshot B's) for
every amount, so the explain adds up in the reporting currency too; a line
whose currency has no rate keeps its amounts in its own currency only
(``fx_missing``) and the reporting totals are then null.
"""

from __future__ import annotations

import math
from collections import defaultdict
from collections.abc import Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any, Final

from quantra_orchestrator.pnl.cash import UNAVAILABLE_KINDS

LEGS: Final[tuple[str, ...]] = (
    "carry",
    "market",
    "new",
    "removed",
    "amended",
    "residual",
    "unpriced",
    "cash",
)
TOP_MOVERS: Final[int] = 20
TOP_REFUSED: Final[int] = 10


@dataclass(frozen=True, slots=True)
class Factor:
    """One changed market object of a factor split (its roll pass is ``rows``)."""

    key: str
    kind: str
    id: str
    name: str | None
    change: str
    version_a: int | None
    version_b: int | None
    quotes_moved: int
    rows: Mapping[str, Mapping[str, Any]] = field(default_factory=dict)


def position_value(row: Mapping[str, Any] | None) -> float | None:
    """``npv x quantity`` of a priced result, else ``None``."""

    if row is None or row.get("status") != "priced":
        return None
    npv = row.get("npv")
    if not isinstance(npv, int | float) or not math.isfinite(npv):
        return None
    return float(npv) * float(row.get("quantity") or 0.0)


def _key(row: Mapping[str, Any]) -> tuple[str, str]:
    return str(row["product_kind"]), str(row["trade_id"])


def _keyed(rows: Iterable[Mapping[str, Any]]) -> dict[tuple[str, str], Mapping[str, Any]]:
    out: dict[tuple[str, str], Mapping[str, Any]] = {}
    for row in rows:
        out.setdefault(_key(row), row)
    return out


def is_amended(a: Mapping[str, Any], b: Mapping[str, Any]) -> list[str]:
    """What changed on a trade between the two runs (empty: unchanged)."""

    why: list[str] = []
    if str(a.get("priced_trade_id") or "") != str(b.get("priced_trade_id") or ""):
        why.append("priced_row")
    if float(a.get("quantity") or 0.0) != float(b.get("quantity") or 0.0):
        why.append("quantity")
    va, vb = a.get("trade_version"), b.get("trade_version")
    if va is not None and vb is not None and int(va) != int(vb):
        why.append("trade_version")
    ca, cb = a.get("currency"), b.get("currency")
    if ca and cb and ca != cb:
        why.append("currency")
    return why


def position_cash(row: Mapping[str, Any] | None) -> float | None:
    """Cash a cash-pass result settled in the window x quantity, else ``None``."""

    if row is None or row.get("status") != "priced":
        return None
    raw = row.get("cash")
    if raw is None:
        raw = (row.get("measures") or {}).get("cash")
    if not isinstance(raw, int | float) or isinstance(raw, bool) or not math.isfinite(raw):
        return None
    return float(raw) * float(row.get("quantity") or 0.0)


def common_positions(
    a_rows: Iterable[Mapping[str, Any]], b_rows: Iterable[Mapping[str, Any]]
) -> list[str]:
    """B's position ids of the unchanged trades priced in both runs (the roll's scope)."""

    a_by = _keyed(a_rows)
    out: list[str] = []
    for b in sorted(b_rows, key=lambda r: int(r.get("seq") or 0)):
        a = a_by.get(_key(b))
        if a is None or is_amended(a, b):
            continue
        if position_value(a) is None or position_value(b) is None:
            continue
        out.append(str(b["position_id"]))
    return out


def _error_of(row: Mapping[str, Any] | None, side: str) -> dict[str, Any]:
    err = dict((row or {}).get("error") or {})
    if not err:
        err = {
            "code": "not_priced",
            "message": f"The trade has no price in {side}.",
        }
    err["side"] = side
    return err


def _rate(currency: str | None, target: str, fx: Mapping[tuple[str, str], float]) -> float | None:
    if currency is None:
        return None
    if currency == target:
        return 1.0
    return fx.get((currency, target))


def _mul(value: float | None, rate: float | None) -> float | None:
    if value is None or rate is None:
        return None
    return value * rate


def build_lines(  # noqa: PLR0912, PLR0915 -- one pass over the categories
    a_rows: Sequence[Mapping[str, Any]],
    b_rows: Sequence[Mapping[str, Any]],
    roll_rows: Mapping[str, Mapping[str, Any]],
    *,
    factors: Sequence[Factor] = (),
    fx: Mapping[tuple[str, str], float],
    reporting_currency: str,
    counterparties: Mapping[str, str | None] | None = None,
    roll_ran: bool = True,
    cash_rows: Mapping[str, Mapping[str, Any]] | None = None,
    cash_scope: frozenset[str] | None = None,
) -> list[dict[str, Any]]:
    """One line per trade: B's order first, then the removed trades in A's order.

    ``roll_rows`` / ``factor.rows`` / ``cash_rows`` are keyed by B's position
    id. ``cash_rows`` (the cash pass: the common trades at A's date) carry
    ``measures.cash`` (or ``cash``): the cash one unit settled in (A, B].
    ``cash_scope``: the positions the cash pass priced; a common trade outside
    it settled nothing (0), except the products that report no flows (null).
    ``None``: no cash at all (the lines' ``cash`` stay null).
    """

    cps = counterparties or {}
    a_by = _keyed(a_rows)
    b_keys = set()
    ordered: list[tuple[Mapping[str, Any] | None, Mapping[str, Any] | None]] = []
    for row_b in sorted(b_rows, key=lambda r: int(r.get("seq") or 0)):
        k = _key(row_b)
        if k in b_keys:
            continue
        b_keys.add(k)
        ordered.append((a_by.get(k), row_b))
    for row_a in sorted(a_rows, key=lambda r: int(r.get("seq") or 0)):
        if _key(row_a) not in b_keys:
            b_keys.add(_key(row_a))
            ordered.append((row_a, None))

    lines: list[dict[str, Any]] = []
    for seq, (a, b) in enumerate(ordered):
        ref = b if b is not None else a
        assert ref is not None  # nosec B101 -- one side always exists
        pa, pb = position_value(a), position_value(b)
        if a is not None and b is not None:
            amended_why = is_amended(a, b)
            category = "amended" if amended_why else "common"
        else:
            amended_why = []
            category = "new" if a is None else "removed"
        priced_side: Mapping[str, Any] = ref
        if pb is not None and b is not None:
            priced_side = b
        elif pa is not None and a is not None:
            priced_side = a
        currency = priced_side.get("currency") or ref.get("currency")
        line: dict[str, Any] = {
            "seq": seq,
            "category": category,
            "status": "ok",
            "position_a_id": str(a["position_id"]) if a is not None else None,
            "position_b_id": str(b["position_id"]) if b is not None else None,
            "book_id": str(ref.get("book_id")) if ref.get("book_id") else None,
            "book_name": ref.get("book_name"),
            "product_kind": str(ref["product_kind"]),
            "trade_id": str(ref["trade_id"]),
            "priced_trade_id": (
                str(ref["priced_trade_id"]) if ref.get("priced_trade_id") else None
            ),
            "trade_name": ref.get("trade_name"),
            "counterparty": cps.get(str(ref["trade_id"])),
            "currency": currency,
            "quantity_a": float(a["quantity"]) if a is not None else None,
            "quantity_b": float(b["quantity"]) if b is not None else None,
            "npv_a": pa,
            "npv_b": pb,
            "npv_roll": None,
            "pnl": None,
            "carry": None,
            "market": None,
            "residual": None,
            "cash": None,
            "factors": None,
            "error": None,
            "pricing_history_a_id": (
                str(a["pricing_history_id"]) if a and a.get("pricing_history_id") else None
            ),
            "pricing_history_b_id": (
                str(b["pricing_history_id"]) if b and b.get("pricing_history_id") else None
            ),
            "unpriced": None,
        }
        if category == "new":
            if pb is None:
                line.update(status="excluded", error=_error_of(b, "B"))
            else:
                line["pnl"] = pb
        elif category == "removed":
            if pa is None:
                line.update(status="excluded", error=_error_of(a, "A"))
            else:
                line["pnl"] = -pa
        elif pa is None or pb is None:
            line.update(
                status="excluded",
                error=_error_of(a if pa is None else b, "A" if pa is None else "B"),
            )
        elif category == "amended":
            line["pnl"] = pb - pa
            line["error"] = {
                "code": "trade_amended",
                "message": "The trade changed between the runs: " + ", ".join(amended_why) + ".",
                "changed": amended_why,
            }
        else:
            assert b is not None  # nosec B101 -- a common trade is in B
            pos_b = str(b["position_id"])
            cash: float | None = None
            if cash_scope is not None and line["product_kind"] not in UNAVAILABLE_KINDS:
                cash = position_cash((cash_rows or {}).get(pos_b)) if pos_b in cash_scope else 0.0
            line["cash"] = cash
            received = cash or 0.0
            line["pnl"] = pb - pa + received
            roll = roll_rows.get(str(b["position_id"]))
            pr = position_value(roll)
            if pr is None:
                line["status"] = "residual"
                line["residual"] = pb - pa + received
                if roll is None:
                    line["error"] = {
                        "code": "roll_not_priced",
                        "message": (
                            "The roll pass did not price this trade"
                            + ("." if roll_ran else " (no roll pass ran).")
                        ),
                        "side": "roll",
                    }
                else:
                    line["error"] = _error_of(roll, "roll")
            else:
                line["npv_roll"] = pr
                line["carry"] = pr - pa + received
                line["market"] = pb - pr
                line["residual"] = 0.0
                if factors:
                    contributions: dict[str, float | None] = {}
                    for f in factors:
                        fv = position_value(f.rows.get(str(b["position_id"])))
                        contributions[f.key] = fv - pr if fv is not None else None
                    known = [v for v in contributions.values() if v is not None]
                    cross = (
                        line["market"] - sum(known) if len(known) == len(contributions) else None
                    )
                    line["factors"] = {"by_factor": contributions, "cross_term": cross}
        if line["status"] == "excluded":
            line["unpriced"] = (pb or 0.0) - (pa or 0.0)
        rate = _rate(currency, reporting_currency, fx)
        line["fx_rate"] = rate
        line["fx_missing"] = rate is None
        for leg in ("pnl", "carry", "market", "residual", "cash"):
            line[f"{leg}_reporting"] = _mul(line[leg], rate)
        line["driver"] = _driver(line, factors)
        lines.append(line)
    return lines


def _driver(line: Mapping[str, Any], factors: Sequence[Factor]) -> str | None:
    """The explain leg that drives a line's P&L."""

    status, category = line["status"], line["category"]
    if status == "excluded":
        return None
    if status == "residual":
        return "residual"
    if category != "common":
        return str(category)
    carry, market = abs(line["carry"] or 0.0), abs(line["market"] or 0.0)
    if carry >= market:
        return "carry"
    contributions = (line.get("factors") or {}).get("by_factor") or {}
    named = {f.key: f for f in factors}
    best = max(
        ((k, v) for k, v in contributions.items() if v is not None),
        key=lambda kv: abs(kv[1]),
        default=None,
    )
    if best is not None and best[0] in named:
        return f"market:{best[0]}"
    return "market"


# --------------------------------------------------------------------------- summary


def _legs(line: Mapping[str, Any]) -> dict[str, float]:
    """A line's P&L split over the explain legs (own currency)."""

    out = dict.fromkeys(LEGS, 0.0)
    if line["status"] == "excluded":
        out["unpriced"] = float(line["unpriced"] or 0.0)
        return out
    pnl = float(line["pnl"] or 0.0)
    out["cash"] = float(line.get("cash") or 0.0)
    if line["category"] != "common":
        out[str(line["category"])] = pnl
    elif line["status"] == "residual":
        out["residual"] = pnl
    else:
        out["carry"] = float(line["carry"] or 0.0)
        out["market"] = float(line["market"] or 0.0)
    return out


class _Acc:
    """Sums of one bucket: per currency and in the reporting currency."""

    def __init__(self) -> None:
        self.count = 0
        self.ccy: dict[str, dict[str, float]] = defaultdict(
            lambda: dict.fromkeys(("npv_a", "npv_b", "pnl", *LEGS), 0.0)
        )
        self.rep = dict.fromkeys(("npv_a", "npv_b", "pnl", *LEGS), 0.0)
        self.fx_missing = 0
        self.status: dict[str, int] = defaultdict(int)

    def add(self, line: Mapping[str, Any]) -> None:
        self.count += 1
        self.status[str(line["status"])] += 1
        ccy = str(line["currency"] or "?")
        legs = _legs(line)
        values = {
            "npv_a": float(line["npv_a"] or 0.0),
            "npv_b": float(line["npv_b"] or 0.0),
            "pnl": float(line["pnl"] or 0.0) if line["status"] != "excluded" else 0.0,
            **legs,
        }
        for k, v in values.items():
            self.ccy[ccy][k] += v
        rate = line.get("fx_rate")
        if rate is None:
            if any(values.values()):
                self.fx_missing += 1
            return
        for k, v in values.items():
            self.rep[k] += v * float(rate)

    def reporting(self) -> dict[str, float] | None:
        return None if self.fx_missing else dict(self.rep)


def _bucket(key: str | None, name: str | None, acc: _Acc) -> dict[str, Any]:
    rep = acc.reporting()
    return {
        "key": key,
        "name": name,
        "count": acc.count,
        "ok": acc.status.get("ok", 0),
        "residual_count": acc.status.get("residual", 0),
        "excluded": acc.status.get("excluded", 0),
        "pnl_reporting": rep["pnl"] if rep else None,
        "legs_reporting": {k: rep[k] for k in LEGS} if rep else None,
        "pnl_by_currency": {c: v["pnl"] for c, v in sorted(acc.ccy.items())},
        "fx_missing": acc.fx_missing,
    }


def _breakdown(
    lines: Sequence[Mapping[str, Any]],
    key_of: Callable[[Mapping[str, Any]], str | None],
    name_of: Callable[[Mapping[str, Any]], str | None],
) -> list[dict[str, Any]]:
    accs: dict[str | None, _Acc] = {}
    names: dict[str | None, str | None] = {}
    for line in lines:
        k = key_of(line)
        accs.setdefault(k, _Acc()).add(line)
        names.setdefault(k, name_of(line))
    buckets = [_bucket(k, names.get(k), acc) for k, acc in accs.items()]
    buckets.sort(
        key=lambda b: (
            -abs(b["pnl_reporting"])
            if b["pnl_reporting"] is not None
            else -sum(abs(v) for v in b["pnl_by_currency"].values()),
            str(b["key"]),
        )
    )
    return buckets


def _magnitude(line: Mapping[str, Any]) -> float:
    for key in ("pnl_reporting", "pnl"):
        v = line.get(key)
        if isinstance(v, int | float):
            return abs(float(v))
    return 0.0


def _mover(line: Mapping[str, Any]) -> dict[str, Any]:
    keys = (
        "seq",
        "trade_id",
        "priced_trade_id",
        "trade_name",
        "product_kind",
        "book_name",
        "counterparty",
        "category",
        "status",
        "currency",
        "npv_a",
        "npv_b",
        "npv_roll",
        "pnl",
        "pnl_reporting",
        "carry",
        "market",
        "residual",
        "cash",
        "driver",
        "error",
    )
    return {k: line.get(k) for k in keys}


def summarize(
    lines: Sequence[Mapping[str, Any]],
    *,
    reporting_currency: str,
    factors: Sequence[Factor] = (),
    top_movers: int = TOP_MOVERS,
    top_refused: int = TOP_REFUSED,
) -> dict[str, Any]:
    """Totals, explain, counts, breakdowns, top movers and refused of a report."""

    total = _Acc()
    for line in lines:
        total.add(line)
    rep = total.reporting()
    counts = {
        "lines": len(lines),
        "common": sum(1 for x in lines if x["category"] == "common"),
        "new": sum(1 for x in lines if x["category"] == "new"),
        "removed": sum(1 for x in lines if x["category"] == "removed"),
        "amended": sum(1 for x in lines if x["category"] == "amended"),
        "ok": total.status.get("ok", 0),
        "residual": total.status.get("residual", 0),
        "excluded": total.status.get("excluded", 0),
        "fx_missing": total.fx_missing,
        "cash_not_available": sum(
            1
            for x in lines
            if x["category"] == "common" and x["status"] != "excluded" and x.get("cash") is None
        ),
    }
    fx_missing_ccys = sorted({str(x["currency"] or "?") for x in lines if x.get("fx_rate") is None})

    explain: dict[str, Any] = {
        "currency": reporting_currency if rep else None,
        "npv_a": rep["npv_a"] if rep else None,
        "npv_b": rep["npv_b"] if rep else None,
        "pnl": rep["pnl"] if rep else None,
        **{leg: (rep[leg] if rep else None) for leg in LEGS},
        "factors": [],
        "cross_term": None,
        "factor_lines_missing": 0,
    }
    if factors:
        sums = dict.fromkeys((f.key for f in factors), 0.0)
        missing = 0
        for line in lines:
            fx_rate = line.get("fx_rate")
            split = line.get("factors")
            if line["status"] != "ok" or line["category"] != "common" or not split:
                continue
            if split.get("cross_term") is None:
                missing += 1  # a factor pass did not price it: its share sits in the cross term
            if fx_rate is None:
                continue
            for k, v in split["by_factor"].items():
                if v is not None:
                    sums[k] += float(v) * float(fx_rate)
        # The cross term closes the market move: market = sum of factors + cross term.
        cross = (rep["market"] - sum(sums.values())) if rep else 0.0
        explain["factor_lines_missing"] = missing
        explain["factors"] = [
            {
                "key": f.key,
                "kind": f.kind,
                "id": f.id,
                "name": f.name,
                "change": f.change,
                "version_a": f.version_a,
                "version_b": f.version_b,
                "quotes_moved": f.quotes_moved,
                "pnl": sums[f.key] if rep else None,
            }
            for f in factors
        ]
        explain["cross_term"] = cross if rep else None

    waterfall: list[dict[str, Any]] | None = None
    if rep:
        waterfall = [{"step": "npv_a", "value": rep["npv_a"]}]
        waterfall.append({"step": "carry", "value": rep["carry"]})
        if factors:
            waterfall.extend(
                {"step": f"factor:{f['key']}", "value": f["pnl"]} for f in explain["factors"]
            )
            waterfall.append({"step": "cross_term", "value": explain["cross_term"]})
        else:
            waterfall.append({"step": "market", "value": rep["market"]})
        for leg in ("new", "removed", "amended", "residual"):
            waterfall.append({"step": leg, "value": rep[leg]})
        # Coupons and settlements received leave the positions' value as cash.
        waterfall.append({"step": "cash_settled", "value": -rep["cash"]})
        waterfall.append({"step": "unpriced", "value": rep["unpriced"]})
        waterfall.append({"step": "npv_b", "value": rep["npv_b"]})

    by_currency: dict[str, dict[str, float]] = {c: dict(v) for c, v in sorted(total.ccy.items())}

    ranked = sorted(
        (x for x in lines if x["status"] in ("ok", "residual")),
        key=lambda x: (-_magnitude(x), int(x["seq"])),
    )
    refused = sorted(
        (x for x in lines if x["status"] in ("residual", "excluded")),
        key=lambda x: (
            -max(
                _magnitude(x), abs(float(x.get("npv_a") or 0.0)), abs(float(x.get("npv_b") or 0.0))
            ),
            int(x["seq"]),
        ),
    )
    return {
        "reporting_currency": reporting_currency,
        "fx_missing": bool(total.fx_missing),
        "fx_missing_currencies": fx_missing_ccys if total.fx_missing else [],
        "totals": {
            "npv_a": rep["npv_a"] if rep else None,
            "npv_b": rep["npv_b"] if rep else None,
            "pnl": rep["pnl"] if rep else None,
            "by_currency": by_currency,
        },
        "explain": explain,
        "waterfall": waterfall,
        "counts": counts,
        "breakdowns": {
            "by_book": _breakdown(lines, lambda x: x.get("book_id"), lambda x: x.get("book_name")),
            "by_product": _breakdown(lines, lambda x: x["product_kind"], lambda _x: None),
            "by_currency": _breakdown(lines, lambda x: x.get("currency"), lambda _x: None),
            "by_counterparty": _breakdown(
                lines, lambda x: x.get("counterparty"), lambda x: x.get("counterparty")
            ),
        },
        "top_movers": [_mover(x) for x in ranked[:top_movers]],
        "top_refused": [_mover(x) for x in refused[:top_refused]],
    }


__all__ = [
    "LEGS",
    "Factor",
    "build_lines",
    "common_positions",
    "is_amended",
    "position_cash",
    "position_value",
    "summarize",
]
