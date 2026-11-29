"""Scheduled-ingest windows and failure reporting.

* ``--lookback-days`` makes every scheduled run re-read the recent past, so
  feeds that publish a few days late, and the previous month's last days,
  are always covered.
* A source that fails, or a configured series that returns no row, makes
  the run exit 2 unless ``--best-effort``; every run writes
  ``md.ingestion_log``.
* FRED without an API key is a one-line skip, not a failure.
"""

from __future__ import annotations

from collections.abc import AsyncIterator, Sequence
from contextlib import asynccontextmanager
from datetime import UTC, date, datetime
from typing import Any

import pytest

from quantra_md_ingester import pipeline
from quantra_md_ingester.cli import _exit_code, _include_restricted, _window_start, build_parser
from quantra_md_ingester.connectors.ecb import EcbAdapter, EcbSeriesSpec
from quantra_md_ingester.connectors.fred import FredAdapter, FredSeriesSpec
from quantra_md_ingester.models import QuoteRecord
from quantra_md_ingester.pipeline import IngestResult, SourceReport, fetch_sources


def _quote(cid: str) -> QuoteRecord:
    return QuoteRecord(
        canonical_id=cid, as_of=datetime(2026, 11, 13, tzinfo=UTC), value=0.04, source="X"
    )


# --- window -----------------------------------------------------------------


def test_lookback_days_covers_the_previous_month_tail() -> None:
    args = build_parser().parse_args(["ingest", "--source", "boe_ois", "--lookback-days", "10"])
    # Run on the 2nd: the window starts in the previous month.
    assert _window_start(args, date(2026, 12, 2)) == date(2026, 11, 22)


def test_lookback_and_month_start_take_the_earlier_start() -> None:
    args = build_parser().parse_args(
        ["ingest", "--lookback-days", "3", "--since-month-start", "--source", "treasury"]
    )
    assert _window_start(args, date(2026, 11, 20)) == date(2026, 11, 1)
    assert _window_start(args, date(2026, 11, 2)) == date(2026, 10, 30)


def test_explicit_start_date_wins_over_lookback() -> None:
    args = build_parser().parse_args(
        ["ingest", "--start-date", "2026-11-10", "--lookback-days", "30"]
    )
    assert _window_start(args, date(2026, 11, 16)) == date(2026, 11, 10)


def test_lookback_days_rejects_negative_values() -> None:
    with pytest.raises(SystemExit):
        build_parser().parse_args(["ingest", "--lookback-days", "-1"])


def test_include_restricted_flag_and_environment(monkeypatch: pytest.MonkeyPatch) -> None:
    parser = build_parser()
    monkeypatch.delenv("MD_INCLUDE_RESTRICTED_SERIES", raising=False)
    assert _include_restricted(parser.parse_args(["ingest"])) is False
    assert _include_restricted(parser.parse_args(["ingest", "--include-restricted"])) is True
    monkeypatch.setenv("MD_INCLUDE_RESTRICTED_SERIES", "true")
    assert _include_restricted(parser.parse_args(["ingest"])) is True


# --- per-source reports -----------------------------------------------------


def test_report_status_rules() -> None:
    assert SourceReport("a", ("X", "Y"), [_quote("X"), _quote("Y")]).status == "success"
    partial = SourceReport("a", ("X", "Y"), [_quote("X")])
    assert (partial.status, partial.missing) == ("partial", ["Y"])
    assert SourceReport("a", ("X",), []).status == "failed"
    assert SourceReport("a", ("X",), [], errors=[{"error": "boom"}]).status == "failed"
    assert SourceReport("fred", skipped="no key").status == "skipped"
    assert SourceReport("fred", skipped="no key").ok


class _Exploding:
    errors: list[dict[str, str]]

    def __init__(self) -> None:
        self.errors = []

    def fetch_series(self, specs: Sequence[Any], as_of: date, start: date | None = None) -> Any:
        msg = "connection refused"
        raise OSError(msg)


async def test_one_failing_source_does_not_stop_the_others(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(pipeline, "TreasuryAdapter", _Exploding)
    reports = await fetch_sources({"treasury", "synthetic"}, date(2026, 11, 13), date(2026, 11, 13))
    by_source = {r.source: r for r in reports}
    assert by_source["treasury"].status == "failed"
    assert "connection refused" in by_source["treasury"].errors[0]["error"]
    assert by_source["synthetic"].status == "success"
    assert by_source["synthetic"].quotes


async def test_fred_without_key_is_skipped(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("FRED_API_KEY", raising=False)
    (report,) = await fetch_sources({"fred"}, date(2026, 11, 13), date(2026, 11, 3))
    assert report.status == "skipped"
    assert report.skipped == "FRED_API_KEY is not set"


async def test_boe_sources_are_skipped_unless_switched_on(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("QUANTRA_BOE_DATA", raising=False)
    # A BoE adapter that ran would report "failed", not "skipped".
    monkeypatch.setattr(pipeline, "BoeAdapter", _Exploding)
    monkeypatch.setattr(pipeline, "BoeOisCurveAdapter", _Exploding)
    monkeypatch.setattr(pipeline, "BoeGovtCurveAdapter", _Exploding)
    reports = await fetch_sources(
        {"boe", "boe_ois", "boe_sonia", "synthetic"}, date(2026, 11, 13), date(2026, 11, 13)
    )
    by_source = {r.source: r for r in reports}
    for name in ("boe", "boe_ois", "boe_sonia"):
        assert by_source[name].status == "skipped"
        assert "QUANTRA_BOE_DATA=1" in (by_source[name].skipped or "")
        assert not by_source[name].quotes
    assert by_source["synthetic"].status == "success"


async def test_boe_sources_run_when_switched_on(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("QUANTRA_BOE_DATA", "1")
    monkeypatch.setattr(pipeline, "BoeOisCurveAdapter", _Exploding)
    (report,) = await fetch_sources({"boe_ois"}, date(2026, 11, 13), date(2026, 11, 13))
    # The adapter was called (and failed here): the source ran.
    assert report.status == "failed"


# --- exit status --------------------------------------------------------------


def _result(**sources: SourceReport) -> dict[str, object]:
    res = IngestResult(
        fetched=0,
        upserted=0,
        skipped_invalid_canonical_id=0,
        sources={k: v.as_dict() for k, v in sources.items()},
    )
    return {"command": "ingest", **res.as_dict()}


def test_exit_code_is_zero_when_complete_or_skipped() -> None:
    ok = _result(
        boe=SourceReport("boe", ("X",), [_quote("X")]), fred=SourceReport("fred", skipped="k")
    )
    assert _exit_code(ok) == 0


def test_missing_series_fails_the_run_unless_best_effort(
    capsys: pytest.CaptureFixture[str],
) -> None:
    incomplete = _result(boe=SourceReport("boe", ("X", "Y"), [_quote("X")]))
    assert _exit_code(incomplete) == 2
    err = capsys.readouterr().err
    assert "source boe partial" in err
    assert "1 configured series without a row" in err
    assert _exit_code({**incomplete, "best_effort": True}) == 0
    assert "best effort" in capsys.readouterr().err


def test_non_ingest_commands_exit_zero() -> None:
    assert _exit_code({"command": "roll-curve-dates", "rolled": []}) == 0


# --- monthly series are always requested a few months back -----------------


def test_ecb_monthly_series_window_reaches_back(monkeypatch: pytest.MonkeyPatch) -> None:
    seen: list[str] = []

    class _Resp:
        def __enter__(self) -> _Resp:
            return self

        def __exit__(self, *exc: object) -> None:
            return None

        def read(self) -> bytes:
            return b"TIME_PERIOD,OBS_VALUE\n2026-09,2.1\n"

    def fake_urlopen(url: str, timeout: int) -> _Resp:
        seen.append(url)
        return _Resp()

    monkeypatch.setattr("quantra_md_ingester.connectors.ecb.urlopen", fake_urlopen)
    spec = EcbSeriesSpec(
        flow="ICP",
        series_key="M.U2.N.000000.4.ANR",
        canonical_id="EUR.INFLATION.HICP.OVERALL.1M.RATE",
        tenor="1M",
        description="HICP",
        base_currency="EUR",
        quote_currency="",
        normalized_unit="decimal_rate",
    )
    (rec,) = EcbAdapter().fetch_series([spec], date(2026, 11, 16), date(2026, 11, 6))
    assert "startPeriod=2026-07" in seen[0]
    assert rec.frequency == "monthly"
    assert rec.value == pytest.approx(0.021)


def test_fred_monthly_series_window_reaches_back(monkeypatch: pytest.MonkeyPatch) -> None:
    starts: list[date] = []

    def fake(
        self: FredAdapter, spec: FredSeriesSpec, start_date: date, end_date: date
    ) -> list[Any]:
        starts.append(start_date)
        return []

    monkeypatch.setattr(FredAdapter, "_fetch_series", fake)
    specs = [
        FredSeriesSpec("DGS10", "USD.RATES.UST.DGS.10Y.YIELD", "10Y", "d"),
        FredSeriesSpec(
            "CPIAUCSL", "USD.INFLATION.CPI.CPIAUCSL.1M.LEVEL", "1M", "c", "level", "monthly"
        ),
    ]
    FredAdapter(api_key="k").fetch_series(specs, date(2026, 11, 16), date(2026, 11, 6))
    assert starts == [date(2026, 11, 6), date(2026, 7, 19)]


async def test_catalogue_rows_get_the_connector_frequency_and_description() -> None:
    statements: list[dict[str, Any]] = []

    class _Conn:
        async def execute(self, stmt: Any, params: dict[str, Any]) -> None:
            if "INSERT INTO canonical_ids" in str(stmt):
                statements.append(params)

    class _Engine:
        @asynccontextmanager
        async def begin(self) -> AsyncIterator[_Conn]:
            yield _Conn()

    quote = _quote("EUR.INFLATION.HICP.OVERALL.1M.RATE")
    quote.frequency = "monthly"
    quote.description = "Euro area HICP overall annual rate of change"
    await pipeline._write_quote_batch(_Engine(), [quote])  # type: ignore[arg-type]
    (params,) = statements
    assert params["frequency"] == "monthly"
    assert params["description"] == "Euro area HICP overall annual rate of change"
