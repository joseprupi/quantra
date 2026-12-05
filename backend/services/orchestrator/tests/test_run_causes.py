"""Structured causes of refused / failed results (``error.cause``)."""

from __future__ import annotations

from datetime import date
from uuid import uuid4

from quantra_orchestrator.pnl.schemas import PnlLine
from quantra_orchestrator.portfolio.schemas import SnapshotWarning
from quantra_orchestrator.runs.causes import (
    base_code,
    cause_key,
    cause_of,
    missing_names,
    with_cause,
    with_names,
)


def test_base_code_strips_the_product() -> None:
    assert base_code("swap_ir_curve_resolution_failed") == "curve_resolution_failed"
    assert base_code("cds_credit_curve_resolution_failed") == "credit_curve_resolution_failed"
    assert base_code("swaption_not_found") == "trade_not_found"
    assert base_code("commodity_swap_refused") == "commodity_swap_refused"
    assert base_code("pricing_as_of_mismatch") == "pricing_as_of_mismatch"


def test_dated_market_object() -> None:
    cause = cause_of(
        "pricing_as_of_mismatch",
        "Commodity curve 'X' is dated ...",
        [
            {
                "kind": "Commodity curve",
                "rule": "pricing_as_of_mismatch",
                "as_of": "2026-12-04",
                "entity": "Example · SYN_CL",
                "product": "commodity_swaps",
                "reference_date": "2026-11-13",
            }
        ],
    )
    assert cause == {
        "type": "market_object_dated",
        "object_kind": "commodity_curve",
        "object_name": "Example · SYN_CL",
        "date": "2026-11-13",
        "as_of": "2026-12-04",
        "relation": "differs",
    }


def test_snapshot_dated_differently() -> None:
    cause = cause_of(
        "swap_ir_snapshot_as_of_mismatch",
        None,
        [
            {
                "entity": "snapshot",
                "id": "s1",
                "name": "EOD",
                "reference_date": "2026-11-20",
                "as_of": "2026-11-21",
                "rule": "pricing_as_of_mismatch",
            }
        ],
    )
    # Not the shared code: other; the shared code reads the snapshot as the object.
    assert cause["type"] == "other"
    cause = cause_of(
        "pricing_as_of_mismatch",
        None,
        [
            {
                "entity": "snapshot",
                "id": "s1",
                "name": "EOD",
                "reference_date": "2026-11-20",
                "as_of": "2026-11-21",
            }
        ],
    )
    assert cause["object_kind"] == "snapshot"
    assert cause["object_name"] == "EOD"


def test_curve_starting_after_the_valuation_date() -> None:
    cause = cause_of(
        "pricing_as_of_before_curve_date",
        None,
        [
            {
                "curve": "USD Treasury",
                "curve_id": "c1",
                "reference_date": "2026-11-27",
                "as_of": "2026-11-26",
            },
            {"engine_detail": "negative time (-0.0027)"},
        ],
    )
    assert cause["type"] == "market_object_dated"
    assert cause["relation"] == "before"
    assert cause["object_kind"] == "curve"
    assert cause["object_name"] == "USD Treasury"
    assert cause["date"] == "2026-11-27"
    assert cause["as_of"] == "2026-11-26"


def test_missing_quote_names_the_series_and_date() -> None:
    cause = cause_of(
        "swap_ir_quote_resolution_failed",
        "Failed to resolve 2 quote ID(s) at as_of=2026-11-26.",
        [
            {"canonical_id": "USD.RATES.UST.OFFICIAL.2Y.PAR", "as_of": "2026-11-26"},
            {"canonical_id": "USD.RATES.UST.OFFICIAL.5Y.PAR", "as_of": "2026-11-26"},
        ],
    )
    assert cause == {
        "type": "quote_missing",
        "object_kind": "quote",
        "quote_id": "USD.RATES.UST.OFFICIAL.2Y.PAR",
        "date": "2026-11-26",
        "as_of": "2026-11-26",
        "more": 1,
    }


def test_missing_fixing() -> None:
    cause = cause_of(
        "missing_required_fixing",
        None,
        [{"index": "EURIBOR_6M", "fixing_date": "2026-06-10", "engine_detail": "..."}],
    )
    assert cause["type"] == "fixing_missing"
    assert cause["index"] == "EURIBOR_6M"
    assert cause["date"] == "2026-06-10"


def test_object_missing_from_the_snapshot() -> None:
    cause = cause_of(
        "snapshot_missing_item",
        None,
        [{"kind": "fx_spot", "id": "f1", "name": "EUR/USD", "market_snapshot_id": "s1"}],
    )
    assert cause == {
        "type": "market_object_missing",
        "object_kind": "fx_spot",
        "object_id": "f1",
        "object_name": "EUR/USD",
        "snapshot_id": "s1",
        "where": "snapshot",
    }


def test_resolution_failure_by_id_gets_its_name_from_the_api() -> None:
    curve_id = str(uuid4())
    cause = cause_of(
        "swap_ir_curve_resolution_failed",
        "Curve not found",
        [{"curve_id": curve_id, "reason": "deleted"}],
    )
    assert cause["type"] == "market_object_missing"
    assert cause["object_kind"] == "curve"
    assert cause["object_id"] == curve_id
    assert cause["reason"] == "deleted"
    assert missing_names([cause]) == {"curves": {curve_id}}
    assert with_names(cause, {curve_id: "EUR ESTR"})["object_name"] == "EUR ESTR"


def test_engine_refusal_carries_the_engine_text() -> None:
    cause = cause_of(
        "engine_pricing_failed",
        "The pricing engine could not price these inputs: time (30.1) is past max curve time",
        [{"engine_message": "time (30.1) is past max curve time (30.0)"}],
    )
    assert cause == {
        "type": "engine_refused",
        "engine_message": "time (30.1) is past max curve time (30.0)",
    }
    refused = cause_of(
        "commodity_swap_refused",
        "...",
        [
            {
                "engine_message": "pricing day needs nearby 1",
                "field": "leg2.periods[4]",
                "period_index": 4,
                "period": "2027-05-01 to 2027-05-31",
            }
        ],
    )
    assert refused["type"] == "engine_refused"
    assert refused["field"] == "leg2.periods[4]"
    assert refused["period_index"] == "4"


def test_timeouts_and_outages() -> None:
    assert cause_of("engine_timeout")["type"] == "timed_out"
    assert cause_of("engine_unavailable")["type"] == "engine_unavailable"


def test_same_cause_same_key() -> None:
    a = cause_of(
        "pricing_as_of_mismatch",
        None,
        [{"kind": "Curve", "entity": "A", "reference_date": "2026-01-01", "as_of": "2026-01-02"}],
    )
    b = cause_of(
        "pricing_as_of_mismatch",
        None,
        [{"kind": "Curve", "entity": "B", "reference_date": "2026-01-01", "as_of": "2026-01-02"}],
    )
    assert cause_key(a) == cause_key(dict(a))
    assert cause_key(a) != cause_key(b)


def test_pnl_line_error_gets_a_cause() -> None:
    assert with_cause(None) is None
    error = with_cause({"code": "engine_timeout", "message": "slow"})
    assert error["cause"] == {"type": "timed_out"}
    line = PnlLine.model_validate(
        {
            "report_id": str(uuid4()),
            "seq": 0,
            "product_kind": "swaps_ir",
            "trade_id": str(uuid4()),
            "category": "common",
            "status": "excluded",
            "error": {
                "code": "snapshot_missing_item",
                "message": "m",
                "details": [{"kind": "curve", "id": "x", "name": "C"}],
            },
        }
    )
    assert line.error is not None
    assert line.error["cause"]["object_name"] == "C"


def test_snapshot_warning_explains_itself() -> None:
    w = SnapshotWarning(
        code="snapshot_item_after_as_of",
        kind="commodity_curve",
        id=uuid4(),
        name="SYN_CL",
        field="as_of_date",
        date=date(2026, 12, 5),
        as_of=date(2026, 12, 4),
    )
    assert w.message is not None
    assert "2026-12-05" in w.message
    assert "2026-12-04" in w.message
    assert w.cause is not None
    assert w.cause["type"] == "snapshot_item_after_as_of"
    assert w.cause["date"] == "2026-12-05"
