"""Tests for ``scripts/seed_demo_books.py``: rolling book trades and rebuilds.

The script lives outside the package; it is loaded here by path. Hermetic:
a fake engine records the SQL the rebuild runs.

* the trades that stop pricing as dates pass (forwards, inflation swaps,
  fixed bonds) carry the roll marker and the book roll reason, so
  ``roll-curve-dates`` moves them with the examples; rolled, they keep their
  shape relative to the examples' date;
* a book written by an older seed is detected by its seeded positions whose
  trades were not created with the rolling reasons;
* the rebuild deletes only rows this seed created (positions and trades),
  never an example and never a trade another live position holds.
"""

from __future__ import annotations

import importlib.util
import sys
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from datetime import date
from pathlib import Path
from typing import Any, cast

import pytest
from sqlalchemy.ext.asyncio import AsyncEngine

from quantra_common import commodity_examples
from quantra_common.demo_examples import (
    BOOK_ROLLING_REASON,
    BOOK_ROLLING_TABLES,
    read_marker,
    roll_entity_json,
)

_PATH = Path(__file__).resolve().parents[3] / "scripts" / "seed_demo_books.py"
_spec = importlib.util.spec_from_file_location("seed_demo_books", _PATH)
assert _spec is not None
assert _spec.loader is not None
books = importlib.util.module_from_spec(_spec)
sys.modules["seed_demo_books"] = books  # dataclasses resolve their module
_spec.loader.exec_module(books)

_AS_OF = date(2026, 11, 3)


def _market() -> Any:
    ids = {
        k: f"id-{k}" for k in ("eur_disc", "usd_disc", "eur_hicp", "idx_hicp", "fx_spot", "cs_eur")
    }
    return books.Market(
        as_of=_AS_OF,
        ids=ids,
        par={"euribor": [(1.0, 0.02), (30.0, 0.03)]},
        short_rates={"sofr": 0.04, "estr": 0.02, "euribor": 0.021},
    )


def test_rolling_kinds_carry_the_marker_and_the_book_reason() -> None:
    for kind in BOOK_ROLLING_TABLES:
        assert books._trade_reason(kind) == BOOK_ROLLING_REASON
        assert read_marker(books._marked(kind, {"a": 1}, _AS_OF)) == _AS_OF
    assert books._trade_reason("commodity_swaps") == commodity_examples.ROLLING_REASON
    assert books._trade_reason("swaps_ir") == books.REASON
    # Seasoned swaps keep their dates: no marker.
    assert books._marked("swaps_ir", {"a": 1}, _AS_OF) == {"a": 1}


def test_a_rolled_forward_and_inflation_swap_keep_their_shape() -> None:
    factory = books.TradeFactory(_market(), 7)
    forward = factory.fx_forward("multi")
    # No date in the name: the maturity moves with the examples.
    assert "20" not in forward.values["name"].split(" ", 1)[1]
    swap = factory.inflation("multi")
    target = date(2027, 5, 4)
    for draft, path in (
        (forward, ("maturity_date",)),
        (swap, ("swaps", 0, "zero_coupon_inflation_swap", "start_date")),
    ):
        marked = books._marked(draft.kind, draft.values["request"], _AS_OF)
        rolled = roll_entity_json(marked, target)
        assert rolled is not None
        before: Any = marked
        after: Any = rolled
        for key in path:
            before, after = before[key], after[key]
        days = (date.fromisoformat(after) - target).days
        assert days == (date.fromisoformat(before) - _AS_OF).days or draft.kind == "fx_forwards"
        assert date.fromisoformat(after) > target
    zc = roll_entity_json(books._marked(swap.kind, swap.values["request"], _AS_OF), target)
    assert zc is not None
    leg = zc["swaps"][0]["zero_coupon_inflation_swap"]
    # Start one week after the examples' date, tenor kept.
    assert leg["start_date"] == "2027-05-11"
    assert leg["maturity_date"][5:] == "05-11"


# --- rebuild ------------------------------------------------------------------


@dataclass
class _Rec:
    sql: str
    params: dict[str, Any]


class _Result:
    def __init__(self, rows: list[dict[str, Any]]) -> None:
        self._rows = rows
        self.rowcount = len(rows)

    def mappings(self) -> _Result:
        return self

    def all(self) -> list[dict[str, Any]]:
        return list(self._rows)

    def __iter__(self) -> Any:
        return iter([tuple(r.values()) for r in self._rows])

    def scalar_one_or_none(self) -> Any:
        return 1


@dataclass
class _Engine:
    handler: Any
    recs: list[_Rec] = field(default_factory=list)

    @asynccontextmanager
    async def connect(self) -> AsyncIterator[_Engine]:
        yield self

    @asynccontextmanager
    async def begin(self) -> AsyncIterator[_Engine]:
        yield self

    async def execute(self, stmt: Any, params: Any = None) -> _Result:
        p = dict(params or {}) if isinstance(params, dict) else {}
        self.recs.append(_Rec(str(stmt), p))
        return _Result(self.handler(str(stmt), p))


def test_stale_book_query_reads_creation_reasons() -> None:
    import asyncio  # noqa: PLC0415

    engine = _Engine(lambda sql, p: [{"book_id": "b-old", "n": 3}] if "GROUP BY" in sql else [])
    stale = asyncio.run(
        books.stale_books(cast(AsyncEngine, engine), "dev-user", {"multi": "b-old", "eur": "b-new"})
    )
    assert stale == ["multi"]
    (rec,) = engine.recs
    assert rec.params["reason"] == books.REASON
    assert set(rec.params["kinds"]) == {*BOOK_ROLLING_TABLES, "commodity_swaps"}
    assert rec.params["book_reason"] == BOOK_ROLLING_REASON
    assert rec.params["commodity_reason"] == commodity_examples.ROLLING_REASON
    assert "owner_uid = :owner" in rec.sql


@pytest.mark.asyncio
async def test_rebuild_deletes_only_rows_this_seed_created() -> None:
    positions = [
        {"id": "p1", "kind": "fx_forwards", "trade_id": "fx-1"},
        {"id": "p2", "kind": "swaps_inflation", "trade_id": "inf-record"},
        # A trade the trade query will not return (an example, someone
        # else's, or held by another position).
        {"id": "p3", "kind": "fx_forwards", "trade_id": "fx-kept"},
    ]

    def handler(sql: str, p: dict[str, Any]) -> list[dict[str, Any]]:
        s = sql.strip()
        if "SELECT p.id::text" in s:
            return positions
        if "AS priced_id" in s:
            out = []
            if "fx-1" in p["ids"]:
                out.append({"id": "fx-1", "priced_id": None})
            if "inf-record" in p["ids"]:
                out.append({"id": "inf-record", "priced_id": "inf-priced"})
            return out
        if s.startswith("SELECT t.id::text AS id"):
            return [{"id": i} for i in p["ids"]]
        if s.startswith("UPDATE"):
            return [{"id": i} for i in p["resource_ids"]]
        return []

    engine = _Engine(handler)
    removed = await books.retire_seeded_positions(cast(AsyncEngine, engine), "dev-user", ["b-old"])
    assert removed == {"fx_forwards": 1, "swaps_inflation": 2, "positions": 3}
    deletes = [r for r in engine.recs if r.sql.strip().startswith("UPDATE")]
    deleted = sorted(i for r in deletes for i in r.params["resource_ids"])
    assert deleted == ["fx-1", "inf-priced", "inf-record", "p1", "p2", "p3"]
    assert "fx-kept" not in deleted
    trade_queries = [r for r in engine.recs if "AS priced_id" in r.sql]
    for r in trade_queries:
        assert "t.name NOT LIKE :example_prefix" in r.sql
        assert "o.id <> ALL(CAST(:positions AS uuid[]))" in r.sql
        assert r.params["example_prefix"] == "Example · %"
        assert set(r.params["reasons"]) == {
            books.REASON,
            BOOK_ROLLING_REASON,
            commodity_examples.ROLLING_REASON,
        }
    versions = [r for r in engine.recs if "entity_versions" in r.sql and "delete" in str(r.params)]
    assert versions
    assert {r.params.get("change_reason") for r in versions} == {books.REBUILD_REASON}


def test_trade_query_fits_every_product_table() -> None:
    from quantra_orchestrator.portfolio.kinds import PRODUCT_KINDS  # noqa: PLC0415

    for kind, (spec, _route) in PRODUCT_KINDS.items():
        has_request = "request" in spec.jsonb_columns
        sql = books._trade_rows_sql(spec.table, has_request=has_request)
        assert ("t.request ->> 'appId'" in sql) == has_request, kind
    assert "request" not in PRODUCT_KINDS["commodity_swaps"][0].jsonb_columns
