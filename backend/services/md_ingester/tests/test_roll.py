"""Tests for the ``roll-curve-dates`` logic.

Hermetic: a tiny fake AsyncEngine replays the SQL round-trips (the latest
complete date read on ``md.quote_points``, the registration of seeded rows
in ``app.managed_entities``, the registered-only UPDATE and the
``app.entity_versions`` row) so no Postgres is touched. These pin:

* the latest date is read per ``series_prefix`` and written to the matching
  curve;
* a target with no quote data is skipped (``latest_date=None``, no UPDATE);
* the UPDATE is owner-scoped, joined on ``managed_entities`` (never on JSON
  the API accepts), idempotent, and every rewritten row gets a version row
  by ``system:roll-curve-dates``;
* registration requires the seed's change reason in ``entity_versions``;
* ``roll_curve_dates`` returns one result per target.

``test_roll_db.py`` runs the same job against a real database.
"""

from __future__ import annotations

import json
from collections.abc import AsyncIterator, Mapping
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from datetime import date
from typing import Any, cast

import pytest
from sqlalchemy.ext.asyncio import AsyncEngine

from quantra_common.demo_examples import marker
from quantra_md_ingester.roll import (
    DEFAULT_ROLL_TARGETS,
    RollTarget,
    latest_example_date,
    roll_curve_dates,
    roll_seed_examples,
)


@dataclass
class _Recording:
    sql: str
    params: dict[str, Any]
    mode: str


class _FakeMappings:
    def __init__(self, rows: list[dict[str, Any]]) -> None:
        self._rows = rows

    def all(self) -> list[dict[str, Any]]:
        return list(self._rows)

    def one_or_none(self) -> dict[str, Any] | None:
        return self._rows[0] if self._rows else None


class _FakeResult:
    def __init__(self, rows: list[dict[str, Any]]) -> None:
        self._rows = rows
        self.rowcount = len(rows)

    def mappings(self) -> _FakeMappings:
        return _FakeMappings(self._rows)

    def scalar_one(self) -> Any:
        (row,) = self._rows
        return next(iter(row.values()))


class _FakeConn:
    def __init__(self, engine: _FakeEngine, mode: str) -> None:
        self._engine = engine
        self._mode = mode

    async def execute(self, stmt: Any, params: dict[str, Any] | None = None) -> _FakeResult:
        sql = str(stmt)
        bound = dict(params or {})
        self._engine.recordings.append(_Recording(sql=sql, params=bound, mode=self._mode))
        return _FakeResult(self._engine.handler(sql, bound))


@dataclass
class _FakeEngine:
    """Replays SQL via a handler; records every statement + its bound params."""

    handler: Any
    recordings: list[_Recording] = field(default_factory=list)

    @asynccontextmanager
    async def connect(self) -> AsyncIterator[_FakeConn]:
        yield _FakeConn(self, "read")

    @asynccontextmanager
    async def begin(self) -> AsyncIterator[_FakeConn]:
        yield _FakeConn(self, "write")


@pytest.fixture(autouse=True)
def _boe_on(monkeypatch: pytest.MonkeyPatch) -> None:
    """The GBP family counts only with the Bank of England feeds on."""

    monkeypatch.setenv("QUANTRA_BOE_DATA", "1")


_GBP = RollTarget(
    label="GBP SONIA OIS (BoE)",
    curve_local_id="md-gbp-boe-ois",
    series_prefix="GBP.RATES.BOE.OIS.",
)


def _md_handler(latest: Mapping[str, date | None]) -> Any:
    """Handler returning per-prefix latest dates and echoing UPDATE rows."""

    def handler(sql: str, params: dict[str, Any]) -> list[dict[str, Any]]:
        s = sql.strip()
        if "per_day" in s:
            prefix = params["prefix"].rstrip("%")
            value = latest.get(prefix)
            return [{"d": value}] if value else []
        if s.startswith("UPDATE"):
            # Simulate one registered curve row being bumped.
            return [{"id": "curve-uuid", "snapshot": {"id": "curve-uuid", "name": "c"}}]
        return []

    return handler


@pytest.mark.asyncio
async def test_roll_bumps_matching_curve_to_latest_date() -> None:
    latest = {"GBP.RATES.BOE.OIS.": date(2026, 7, 14)}
    engine = _FakeEngine(handler=_md_handler(latest))

    results = await roll_curve_dates(
        app_engine=cast(AsyncEngine, engine),
        md_engine=cast(AsyncEngine, engine),
        owner_uid="dev-user",
        targets=[_GBP],
    )

    assert len(results) == 1
    res = results[0]
    assert res.latest_date == date(2026, 7, 14)
    assert res.curves_updated == 1

    writes = [r for r in engine.recordings if r.mode == "write"]
    register, up, version = writes
    # Registration: JSON marker AND the seed's change reason in the history.
    assert "INSERT INTO managed_entities" in register.sql
    assert "change_reason = ANY(CAST(:reasons AS text[]))" in register.sql
    assert register.params["reasons"] == [
        "seeded reference data (rolled daily)",
        "adopted as a rolling demo example",
    ]
    assert register.params["local_id"] == "md-gbp-boe-ois"
    assert register.params["role"] == "md_curve:md-gbp-boe-ois"
    # The UPDATE selects on the registry, never on body JSON.
    assert up.params["ref_date"] == date(2026, 7, 14)
    assert up.params["owner_uid"] == "dev-user"
    assert up.params["role"] == "md_curve:md-gbp-boe-ois"
    assert "reference_date IS DISTINCT FROM :ref_date" in up.sql
    assert "managed_entities" in up.sql
    assert "local_id" not in up.sql
    assert "owner_uid = :owner_uid" in up.sql
    # Audited: one version row by the roll actor.
    assert "INSERT INTO entity_versions" in version.sql
    assert version.params["actor"] == "system:roll-curve-dates"
    assert version.params["reason"] == "rolled to 2026-07-14"
    assert version.params["entity_id"] == "curve-uuid"


@pytest.mark.asyncio
async def test_roll_skips_target_with_no_quotes() -> None:
    engine = _FakeEngine(handler=_md_handler({}))  # no prefix has data

    results = await roll_curve_dates(
        app_engine=cast(AsyncEngine, engine),
        md_engine=cast(AsyncEngine, engine),
        owner_uid="dev-user",
        targets=[_GBP],
    )

    assert results[0].latest_date is None
    assert results[0].curves_updated == 0
    # No UPDATE should have been issued.
    assert [r for r in engine.recordings if r.mode == "write"] == []


@pytest.mark.asyncio
async def test_roll_reads_per_prefix_with_like_pattern() -> None:
    latest = {"GBP.RATES.BOE.OIS.": date(2026, 7, 14)}
    engine = _FakeEngine(handler=_md_handler(latest))

    await roll_curve_dates(
        app_engine=cast(AsyncEngine, engine),
        md_engine=cast(AsyncEngine, engine),
        owner_uid="dev-user",
        targets=[_GBP],
    )

    reads = [r for r in engine.recordings if r.mode == "read"]
    # One read per curve family (BoE on): the shared date needs both.
    assert [r.params["prefix"] for r in reads] == [
        "GBP.RATES.BOE.OIS.%",
        "USD.RATES.UST.OFFICIAL.%",
    ]


@pytest.mark.asyncio
async def test_roll_returns_one_result_per_default_target() -> None:
    # Only the GBP prefix has data; the (unseeded) treasury target is a no-op.
    latest = {"GBP.RATES.BOE.OIS.": date(2026, 7, 14)}
    engine = _FakeEngine(handler=_md_handler(latest))

    results = await roll_curve_dates(
        app_engine=cast(AsyncEngine, engine), md_engine=cast(AsyncEngine, engine)
    )

    assert len(results) == len(DEFAULT_ROLL_TARGETS)
    by_marker = {r.curve_local_id: r for r in results}
    assert by_marker["md-gbp-boe-ois"].curves_updated == 1
    assert by_marker["md-usd-treasury"].latest_date is None
    assert by_marker["md-usd-treasury"].curves_updated == 0


# --- seeded demo examples ---------------------------------------------------

_EX_ANCHOR = date(2025, 1, 15)
_EX_TARGET = date(2026, 11, 16)


def _examples_handler(
    rows_by_table: Mapping[str, list[dict[str, Any]]], latest: Mapping[str, date | None]
) -> Any:
    def handler(sql: str, params: dict[str, Any]) -> list[dict[str, Any]]:
        s = sql.strip()
        if "per_day" in s:
            value = latest.get(params["prefix"].rstrip("%"))
            return [{"d": value}] if value else []
        if s.startswith("SELECT t.id"):
            table = s.split(" FROM ", 1)[1].split()[0]
            return rows_by_table.get(table, [])
        if s.startswith("UPDATE"):
            return [{"snapshot": {"id": params["id"]}}]
        return []

    return handler


def _marked_swap() -> dict[str, Any]:
    return {
        "id": "swap-1",
        "request": {
            "effective_date": "2025-01-22",
            "termination_date": "2030-01-22",
            "seed_example": marker(_EX_ANCHOR),
        },
    }


def _marked_curve() -> dict[str, Any]:
    return {
        "id": "curve-1",
        "body": {"role": "discount", "seed_example": marker(_EX_ANCHOR)},
        "points": [{"point_type": "ZeroRatePoint", "point": {"date": "2026-01-15"}}],
    }


@pytest.mark.asyncio
async def test_examples_roll_to_latest_boe_date_and_keep_tenor() -> None:
    engine = _FakeEngine(
        handler=_examples_handler(
            {"swaps_ir": [_marked_swap()], "curves": [_marked_curve()]},
            {"GBP.RATES.BOE.OIS.": _EX_TARGET},
        )
    )
    result = await roll_seed_examples(
        app_engine=cast(AsyncEngine, engine), md_engine=cast(AsyncEngine, engine)
    )

    assert result.target_date == _EX_TARGET
    assert result.updated["swaps_ir"] == 1
    assert result.updated["curves"] == 1
    assert result.updated["cds"] == 0
    updates = {r.params["id"]: r for r in engine.recordings if r.sql.strip().startswith("UPDATE")}
    swap = json.loads(updates["swap-1"].params["c0"])
    assert swap["effective_date"] == "2026-11-23"
    assert swap["termination_date"] == "2031-11-23"
    assert swap["seed_example"]["anchor"] == "2026-11-16"
    curve = updates["curve-1"]
    assert curve.params["ref_date"] == _EX_TARGET
    points = json.loads(curve.params["c1"])
    assert points[0]["point"]["date"] == "2027-11-16"
    # Registered- and owner-scoped selection; one version row per rewrite.
    selects = [r for r in engine.recordings if r.sql.strip().startswith("SELECT t.id")]
    assert selects
    assert all(
        "JOIN managed_entities" in r.sql
        and "seed_example" not in r.sql
        and "owner_uid = :owner_uid" in r.sql
        for r in selects
    )
    versions = [r for r in engine.recordings if "INSERT INTO entity_versions" in r.sql]
    assert sorted(v.params["entity_id"] for v in versions) == ["curve-1", "swap-1"]
    assert {v.params["actor"] for v in versions} == {"system:roll-curve-dates"}


@pytest.mark.asyncio
async def test_examples_already_at_target_are_not_rewritten() -> None:
    row = {"id": "swap-1", "request": {"seed_example": marker(_EX_TARGET)}}
    engine = _FakeEngine(handler=_examples_handler({"swaps_ir": [row]}, {}))
    result = await roll_seed_examples(
        app_engine=cast(AsyncEngine, engine),
        md_engine=cast(AsyncEngine, engine),
        target_date=_EX_TARGET,
    )
    assert result.as_dict()["total_updated"] == 0
    assert not [r for r in engine.recordings if r.sql.strip().startswith("UPDATE")]


@pytest.mark.asyncio
async def test_examples_roll_to_the_treasury_date_without_boe_data() -> None:
    latest = {"USD.RATES.UST.OFFICIAL.": date(2026, 11, 10), "": date(2026, 11, 12)}
    engine = _FakeEngine(handler=_examples_handler({}, latest))
    assert await latest_example_date(cast(AsyncEngine, engine)) == date(2026, 11, 10)


@pytest.mark.asyncio
async def test_examples_never_follow_series_that_are_not_curve_families() -> None:
    # Synthetic fixings / FX dated today do not move the examples.
    engine = _FakeEngine(handler=_examples_handler({}, {"": date(2026, 11, 12)}))
    assert await latest_example_date(cast(AsyncEngine, engine)) is None

    empty = _FakeEngine(handler=_examples_handler({"swaps_ir": [_marked_swap()]}, {}))
    result = await roll_seed_examples(
        app_engine=cast(AsyncEngine, empty), md_engine=cast(AsyncEngine, empty)
    )
    assert result.target_date is None
    assert result.updated == {}


# --- example books: the trades that roll with the examples -------------------


@pytest.mark.asyncio
async def test_book_trades_roll_under_their_own_role_and_reason() -> None:
    from quantra_common.demo_examples import (  # noqa: PLC0415
        BOOK_ROLE,
        BOOK_ROLLING_REASON,
        BOOK_ROLLING_TABLES,
    )

    forward = {
        "id": "fx-1",
        "request": {
            "maturity_date": "2025-04-15",
            "seed_example": marker(_EX_ANCHOR),
        },
    }

    def handler(sql: str, params: dict[str, Any]) -> list[dict[str, Any]]:
        s = sql.strip()
        if s.startswith("SELECT t.id") and params.get("role") == BOOK_ROLE:
            table = s.split(" FROM ", 1)[1].split()[0]
            return [forward] if table == "fx_forwards" else []
        if s.startswith("UPDATE"):
            return [{"snapshot": {"id": params["id"]}}]
        return []

    engine = _FakeEngine(handler=handler)
    result = await roll_seed_examples(
        app_engine=cast(AsyncEngine, engine),
        md_engine=cast(AsyncEngine, engine),
        target_date=_EX_TARGET,
    )
    assert result.updated["book:fx_forwards"] == 1
    assert result.updated["fx_forwards"] == 0
    # The maturity moves with the anchor (a forward never matures in the book).
    (update,) = [r for r in engine.recordings if r.sql.strip().startswith("UPDATE")]
    rolled = json.loads(update.params["c0"])
    assert rolled["maturity_date"] == "2027-02-14"
    assert rolled["seed_example"]["anchor"] == _EX_TARGET.isoformat()
    # Book rows register only with the book reason; examples with the seed's.
    registers = [
        r
        for r in engine.recordings
        if "INSERT INTO managed_entities" in r.sql and r.params["role"] in {BOOK_ROLE, "example"}
    ]
    book = [r for r in registers if r.params["role"] == BOOK_ROLE]
    assert {r.params["table"] for r in book} == set(BOOK_ROLLING_TABLES)
    assert all(r.params["reasons"] == [BOOK_ROLLING_REASON] for r in book)
    examples = [r for r in registers if r.params["role"] == "example"]
    assert examples
    assert all(BOOK_ROLLING_REASON not in r.params["reasons"] for r in examples)
    assert all("change_reason = ANY" in r.sql for r in registers)
