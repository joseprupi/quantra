"""Hermetic checks of the trade-list helpers (``data/trade_lists.py``)."""

from __future__ import annotations

import uuid
from datetime import UTC, date, datetime

import pytest
from fastapi import HTTPException

from quantra_orchestrator.data.trade_lists import (
    TradeFilters,
    like_pattern,
    normalise_currency,
    parse_trade_sort,
    summary_where,
    trade_where,
)


def test_sort_keys_map_to_summary_columns() -> None:
    assert parse_trade_sort(None) is None
    assert parse_trade_sort("name") == ("display_name", False)
    assert parse_trade_sort("-maturity") == ("maturity_date", True)
    assert parse_trade_sort("notional") == ("notional", False)
    with pytest.raises(HTTPException) as exc:
        parse_trade_sort("request")
    assert exc.value.status_code == 422


def test_like_pattern_escapes_wildcards() -> None:
    assert like_pattern(" Foo ") == "%foo%"
    assert like_pattern("5%_x\\") == "%5\\%\\_x\\\\%"


def test_currency_is_an_iso_code() -> None:
    assert normalise_currency(" usd ") == "USD"
    assert normalise_currency("") is None
    with pytest.raises(HTTPException):
        normalise_currency("EURO")


def test_filters_build_bound_conditions() -> None:
    filters = TradeFilters(
        q="payer",
        currency="EUR",
        maturity_from=date(2030, 1, 1),
        maturity_to=date(2030, 12, 31),
        created_to=date(2026, 11, 20),
        book_ids=["b1"],
    )
    clauses, binds = trade_where(filters, product_kind="swaps_ir")
    sql = " AND ".join(clauses)
    assert "(t.search_text LIKE :tf_q OR t.name = :tf_qname)" in sql
    assert "t.currency = :tf_ccy" in sql
    assert "app.positions" in sql
    assert binds["tf_q"] == "%payer%"
    assert binds["tf_qname"] == "payer"
    assert binds["tf_kind"] == "swaps_ir"
    assert binds["tf_ct"] == datetime(2026, 11, 21, tzinfo=UTC)
    # Values never reach the SQL text.
    assert "payer" not in sql
    assert "EUR" not in sql


def test_q_with_an_id_matches_the_row_or_its_portal_save() -> None:
    row_id = uuid.uuid4()
    clauses, binds = summary_where(TradeFilters(q=str(row_id)), alias="s")
    assert clauses == ["(s.id = CAST(:tf_qid AS uuid) OR s.priced_row_id = CAST(:tf_qid AS uuid))"]
    assert binds == {"tf_qid": str(row_id)}


def test_reversed_ranges_are_refused() -> None:
    with pytest.raises(HTTPException):
        TradeFilters(maturity_from=date(2031, 1, 1), maturity_to=date(2030, 1, 1)).check()
