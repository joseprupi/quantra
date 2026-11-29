"""Unit tests for pricing against a market snapshot (no database, no engine)."""

from __future__ import annotations

import re
import uuid
from datetime import UTC, date, datetime
from pathlib import Path
from typing import Any

import pytest
from sqlalchemy import text

from quantra_common.types.market_data import ResolvedQuote
from quantra_orchestrator.portfolio import context
from quantra_orchestrator.portfolio.context import MarketPin
from quantra_orchestrator.portfolio.errors import SnapshotMissingItemError
from quantra_orchestrator.portfolio.kinds import ITEM_KIND_BY_TABLE, ITEM_KINDS, PRODUCT_KINDS
from quantra_orchestrator.portfolio.pinning import (
    PinnedEngine,
    SnapshotQuoteClient,
    rewrite_pinned,
    touches_market_tables,
)
from quantra_orchestrator.portfolio.snapshots import (
    PinnedItem,
    freeze_quotes,
    references,
)

SID = "11111111-2222-3333-4444-555555555555"
SRC = Path(__file__).resolve().parents[1] / "src" / "quantra_orchestrator"


def _pin() -> MarketPin:
    return MarketPin(
        snapshot_id=SID,
        name="EOD 2025-01-15",
        as_of=date(2025, 1, 15),
        item_count=2,
        quotes={("EUR.OIS.1Y", date(2025, 1, 15)): (0.025, "ecb")},
    )


# ---------------------------------------------------------------------------
# SQL rewrite
# ---------------------------------------------------------------------------


def test_rewrite_without_alias_keeps_table_name_as_alias() -> None:
    sql = "SELECT id::text AS id, name FROM app.curves WHERE id = :curve_id AND deleted_at IS NULL"
    out, tables = rewrite_pinned(sql, SID)
    assert tables == ["curves"]
    assert "FROM app.curves WHERE" not in out
    assert ") AS curves WHERE id = :curve_id" in out
    assert f"CAST('{SID}' AS uuid)" in out
    assert "mev.entity_type = 'curves'" in out
    assert "msi.kind = 'curve'" in out


def test_rewrite_keeps_explicit_alias() -> None:
    sql = (
        "SELECT t.id::text AS id, (SELECT MAX(v.version_no) FROM app.entity_versions AS v "
        "WHERE v.entity_type = 'commodity_curves' AND v.entity_id = t.id) AS version "
        "FROM app.commodity_curves AS t WHERE t.id = :resource_id"
    )
    out, tables = rewrite_pinned(sql, SID)
    assert tables == ["commodity_curves"]
    assert ") AS t WHERE t.id = :resource_id" in out
    # The audit-trail subquery is not a market table.
    assert "FROM app.entity_versions AS v" in out


@pytest.mark.parametrize(
    "sql",
    [
        "SELECT id FROM app.swaps_ir WHERE id = :id",
        "SELECT id FROM app.snapshots WHERE id = :id",
        "SELECT id FROM app.curves_extra WHERE id = :id",
        "SELECT 1 FROM app.entity_versions",
    ],
)
def test_other_tables_are_not_touched(sql: str) -> None:
    assert not touches_market_tables(sql)


def test_curve_set_is_not_mistaken_for_curves() -> None:
    out, tables = rewrite_pinned("SELECT id FROM app.curve_sets WHERE id = :id", SID)
    assert tables == ["curve_sets"]
    assert "msi.kind = 'curve_set'" in out


def test_rewrite_refuses_a_non_uuid_snapshot_id() -> None:
    with pytest.raises(ValueError, match="badly formed"):
        rewrite_pinned("SELECT id FROM app.curves", "x'; DROP TABLE app.curves; --")


def test_every_item_kind_is_a_rewritable_table() -> None:
    assert set(ITEM_KIND_BY_TABLE.values()) == set(ITEM_KINDS)
    for table in ITEM_KIND_BY_TABLE:
        assert touches_market_tables(f"SELECT id FROM app.{table} WHERE id = :id")  # noqa: S608


def test_product_kinds_match_pricing_history_kinds() -> None:
    from quantra_orchestrator.pricing.history import VALID_PRODUCT_KINDS  # noqa: PLC0415

    assert set(PRODUCT_KINDS) == set(VALID_PRODUCT_KINDS)


def test_pricing_reads_of_market_tables_are_all_by_id() -> None:
    """Every market-table read on the pricing path selects ``id`` and filters by it.

    The pinned connection compares the live and pinned rows by id; a scan of a
    whole table would refuse every live object the snapshot does not hold.
    """

    pattern = re.compile(
        r"FROM app\.(" + "|".join(ITEM_KIND_BY_TABLE) + r")\b[^\"]*\"[^\"]*\"?\s*\"?[^\"]*",
    )
    roots = [SRC / "pricing", SRC / "commodities", SRC / "sheets"]
    offenders: list[str] = []
    for root in roots:
        for path in root.rglob("*.py"):
            source = path.read_text()
            for match in pattern.finditer(source):
                window = source[match.start() : match.start() + 400]
                if not re.search(r"\bid\s*=\s*:|id::text\s*=\s*ANY|\.id\s*=\s*:", window):
                    offenders.append(f"{path.name}: {window[:80]!r}")
    assert offenders == []


# ---------------------------------------------------------------------------
# Pinned connection
# ---------------------------------------------------------------------------


class _Result:
    def __init__(self, rows: list[dict[str, Any]]) -> None:
        self._rows = rows

    def mappings(self) -> _Result:
        return self

    def all(self) -> list[dict[str, Any]]:
        return list(self._rows)

    def one_or_none(self) -> dict[str, Any] | None:
        return self._rows[0] if self._rows else None

    def freeze(self) -> Any:
        rows = list(self._rows)
        return lambda: _Result(rows)


class _Conn:
    def __init__(self, live: list[dict[str, Any]], pinned: list[dict[str, Any]]) -> None:
        self.live = live
        self.pinned = pinned
        self.sql: list[str] = []

    async def execute(self, statement: Any, parameters: Any = None, **_: Any) -> _Result:
        sql = str(statement)
        self.sql.append(sql)
        return _Result(self.pinned if "market_snapshot_items" in sql else self.live)


class _Engine:
    def __init__(self, conn: _Conn) -> None:
        self.conn = conn

    def connect(self) -> Any:
        conn = self.conn

        class _Ctx:
            async def __aenter__(self) -> _Conn:
                return conn

            async def __aexit__(self, *exc: object) -> None:
                return None

        return _Ctx()


async def test_pinned_read_returns_the_pinned_row() -> None:
    cid = str(uuid.uuid4())
    conn = _Conn(
        live=[{"id": cid, "name": "EUR disc", "points": [{"rate": 0.05}]}],
        pinned=[{"id": cid, "name": "EUR disc", "points": [{"rate": 0.03}]}],
    )
    engine = PinnedEngine(_Engine(conn), _pin())  # type: ignore[arg-type]
    async with engine.connect() as pinned_conn:
        result = await pinned_conn.execute(
            text("SELECT id::text AS id, name, points FROM app.curves WHERE id = :curve_id"),
            {"curve_id": cid},
        )
        row = result.mappings().one_or_none()
    assert row["points"] == [{"rate": 0.03}]
    assert len(conn.sql) == 2  # live check + pinned read


async def test_live_object_missing_from_the_snapshot_is_refused() -> None:
    cid = str(uuid.uuid4())
    conn = _Conn(live=[{"id": cid, "name": "New curve"}], pinned=[])
    engine = PinnedEngine(_Engine(conn), _pin())  # type: ignore[arg-type]
    async with engine.connect() as pinned_conn:
        with pytest.raises(SnapshotMissingItemError) as caught:
            await pinned_conn.execute(
                text("SELECT id::text AS id, name FROM app.vol_surfaces WHERE id = :x"),
                {"x": cid},
            )
    err = caught.value
    assert err.status_code == 422
    assert err.code == "snapshot_missing_item"
    assert err.details == [
        {"kind": "vol_surface", "id": cid, "name": "New curve", "market_snapshot_id": SID}
    ]
    assert "New curve" in str(err.detail)


async def test_object_deleted_after_the_snapshot_still_reads_pinned() -> None:
    cid = str(uuid.uuid4())
    conn = _Conn(live=[], pinned=[{"id": cid, "name": "old"}])
    engine = PinnedEngine(_Engine(conn), _pin())  # type: ignore[arg-type]
    async with engine.connect() as pinned_conn:
        result = await pinned_conn.execute(
            text("SELECT id::text AS id, name FROM app.curves WHERE id = :x"), {"x": cid}
        )
        assert result.mappings().one_or_none()["name"] == "old"


async def test_trade_tables_read_live_once() -> None:
    conn = _Conn(live=[{"id": "t1"}], pinned=[])
    engine = PinnedEngine(_Engine(conn), _pin())  # type: ignore[arg-type]
    async with engine.connect() as pinned_conn:
        result = await pinned_conn.execute(text("SELECT id FROM app.swaps_ir WHERE id = :x"), {})
        assert result.mappings().all() == [{"id": "t1"}]
    assert len(conn.sql) == 1


# ---------------------------------------------------------------------------
# Snapshot quote client
# ---------------------------------------------------------------------------


async def test_snapshot_quote_client_serves_frozen_values_only() -> None:
    client = SnapshotQuoteClient(_pin())
    got = await client.resolve_quotes(
        ["EUR.OIS.1Y", "EUR.OIS.2Y"], datetime(2025, 1, 15, tzinfo=UTC)
    )
    assert got[0].found
    assert got[0].value == 0.025
    assert got[0].is_exact
    assert got[0].source == "ecb"
    assert not got[1].found
    # Another date is a miss, never a carried-forward value.
    other = await client.resolve_quotes(["EUR.OIS.1Y"], date(2025, 1, 16))
    assert not other[0].found


def test_context_variable_defaults_to_live() -> None:
    assert context.current_market_snapshot_id() is None
    token = context.PIN.set(_pin())
    try:
        assert context.current_market_snapshot_id() == SID
    finally:
        context.PIN.reset(token)


# ---------------------------------------------------------------------------
# Snapshot content
# ---------------------------------------------------------------------------


def test_references_collects_ids_and_quote_ids() -> None:
    curve_id = str(uuid.uuid4())
    item = PinnedItem(
        kind="curve_set",
        id=str(uuid.uuid4()),
        version=3,
        name="EUR set",
        payload={
            "id": "self-is-ignored",
            "body": {"curve_refs": [{"curve_id": curve_id.upper(), "role": "discount"}]},
            "points": [{"point": {"quote_id": "EUR.OIS.1Y"}}, {"quote_id": None}],
            "payload": {"vols": {"values": [1, 2], "quote_ids": ["V1", None, ""]}},
        },
    )
    ids, quotes = references(item)
    assert ids == {curve_id}
    assert quotes == {"EUR.OIS.1Y", "V1"}


class _Md:
    def __init__(self) -> None:
        self.calls: list[tuple[list[str], date]] = []

    async def resolve_quotes(self, ids: list[str], as_of: Any, **_: Any) -> list[ResolvedQuote]:
        self.calls.append((list(ids), as_of))
        return [
            ResolvedQuote(canonical_id=i, found=True, value=1.5, source="feed")
            if i.startswith("OK")
            else ResolvedQuote(
                canonical_id=i,
                found=False,
                stale_resolved_as_of=datetime(2024, 12, 1, tzinfo=UTC) if i == "OLD" else None,
            )
            for i in ids
        ]


async def test_freeze_quotes_dates_commodities_at_their_own_date() -> None:
    md = _Md()
    items = [
        PinnedItem("curve", "a", 1, "c", {"points": [{"quote_id": "OK1"}, {"quote_id": "MISS"}]}),
        PinnedItem(
            "commodity_curve",
            "b",
            1,
            "cc",
            {"as_of_date": "2026-11-13", "contract": {"months": [{"quote_id": "OK2"}]}},
        ),
        PinnedItem("fx_spot", "c", 1, "fx", {"quote_id": "OLD"}),
    ]
    frozen = await freeze_quotes(md, items, date(2025, 1, 15))  # type: ignore[arg-type]
    assert sorted(md.calls) == [
        (["MISS", "OK1", "OLD"], date(2025, 1, 15)),
        (["OK2"], date(2026, 11, 13)),
    ]
    assert {(q["canonical_id"], q["as_of"]) for q in frozen.quotes} == {
        ("OK1", date(2025, 1, 15)),
        ("OK2", date(2026, 11, 13)),
    }
    reasons = {u["canonical_id"]: u["reason"] for u in frozen.unresolved}
    assert reasons == {"MISS": "not found", "OLD": "stale (latest value 2024-12-01)"}


def test_items_dated_after_as_of_are_flagged() -> None:
    from quantra_orchestrator.portfolio.snapshots import dated_after  # noqa: PLC0415

    items = [
        PinnedItem("curve", "a", 1, "old", {"reference_date": "2025-01-15"}),
        PinnedItem("curve", "b", 2, "new", {"reference_date": "2025-01-16"}),
        PinnedItem("commodity_curve", "c", 1, "cc", {"as_of_date": "2026-11-13"}),
        PinnedItem("index", "d", 1, "i", {}),
    ]
    warnings = dated_after(items, date(2025, 1, 15))
    assert [(w["id"], w["field"], w["date"]) for w in warnings] == [
        ("b", "reference_date", "2025-01-16"),
        ("c", "as_of_date", "2026-11-13"),
    ]
    assert all(w["code"] == "snapshot_item_after_as_of" for w in warnings)
