"""Public index-history connector (``index_closes`` source) + its config.

Uses ``fixtures/index_closes/SYNTHETIC_XYZ_History.csv`` (invented values,
the ``DATE,<SYMBOL>`` layout of a public daily index-history file).
"""

from __future__ import annotations

from datetime import date
from pathlib import Path

import pytest

from quantra_md_ingester import pipeline as ingester_pipeline
from quantra_md_ingester.canonical import parse_canonical_id, validate_canonical_id
from quantra_md_ingester.cli import _parse_files, build_parser
from quantra_md_ingester.connectors.index_closes import (
    IndexClosesAdapter,
    IndexCloseSeriesSpec,
    parse_history_csv,
)
from quantra_md_ingester.pipeline import (
    ALL_SOURCES,
    DEFAULT_SOURCES,
    SourceReport,
    canonical_source_name,
    fetch_quotes_default,
)
from quantra_md_ingester.specs import default_index_close_config_paths, load_index_close_series

_FIXTURE = Path(__file__).parent / "fixtures" / "index_closes" / "SYNTHETIC_XYZ_History.csv"
_SPEC = IndexCloseSeriesSpec(
    vendor_id="XYZ",
    url="https://example.invalid/XYZ_History.csv",
    canonical_id="USD.EQ.INDEX.XYZ.1D.LEVEL",
    tenor="1D",
    description="synthetic test index",
)


def test_config_maps_the_option_underlyings() -> None:
    (path,) = default_index_close_config_paths()
    by_vendor = {s.vendor_id: s for s in load_index_close_series(path)}
    assert set(by_vendor) == {"RUT", "SPX", "DJX", "NASDAQ100"}
    expected = {
        "RUT": ("USD.EQ.INDEX.RTY.1D.LEVEL", "index_history"),
        "SPX": ("USD.EQ.INDEX.SPX.1D.LEVEL", "index_history"),
        "DJX": ("USD.EQ.INDEX.DJX.1D.LEVEL", "index_history"),
        "NASDAQ100": ("USD.EQ.INDEX.NDX.1D.LEVEL", "fred_graph"),
    }
    for vendor_id, (canonical_id, fmt) in expected.items():
        spec = by_vendor[vendor_id]
        assert (spec.canonical_id, spec.format) == (canonical_id, fmt)
        assert validate_canonical_id(spec.canonical_id)
        parts = parse_canonical_id(spec.canonical_id)
        assert (parts["currency"], parts["field"], parts["tenor"]) == ("USD", "LEVEL", "1D")
    rut = by_vendor["RUT"]
    assert rut.url.startswith("https://")
    assert rut.url.endswith("/RUT_History.csv")
    assert rut.description == "Russell 2000 Index close (public index history)"
    assert by_vendor["NASDAQ100"].url.startswith(
        "https://fred.stlouisfed.org/graph/fredgraph.csv?id=NASDAQ100"
    )


def test_source_is_opt_in() -> None:
    assert "index_closes" in ALL_SOURCES
    assert "index_closes" not in DEFAULT_SOURCES


def test_source_name_is_normalised() -> None:
    assert canonical_source_name(" INDEX_CLOSES ") == "index_closes"
    assert canonical_source_name("index_closes") == "index_closes"


async def test_index_closes_routes_file_overrides_to_the_fetcher(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    seen: list[object] = []

    async def fake(as_of: date, start: date, files: object) -> SourceReport:
        seen.append(files)
        return SourceReport(source="index_closes")

    monkeypatch.setattr(ingester_pipeline, "_fetch_index_closes", fake)
    files = {"RUT": _FIXTURE}
    rows = await fetch_quotes_default(
        {"index_closes"}, date(2024, 2, 1), date(2024, 1, 1), index_close_files=files
    )
    assert rows == []
    assert seen == [files]


def test_parse_filters_window_and_skips_blank_values() -> None:
    rows = list(
        parse_history_csv(
            _FIXTURE.read_text(), _SPEC, start=date(2024, 1, 2), end=date(2024, 1, 31)
        )
    )
    assert [r.as_of.date() for r in rows] == [date(2024, 1, 2), date(2024, 1, 4)]
    assert [r.value for r in rows] == [1001.5, 999.25]
    first = rows[0]
    assert first.units == "level"
    assert first.source == "index_closes"
    assert first.vendor_id == "XYZ"
    assert first.description == "synthetic test index"
    assert first.meta["source_url"] == _SPEC.url
    assert first.as_of.tzinfo is not None


def test_parse_fred_graph_layout_skips_dot_and_blank() -> None:
    spec = IndexCloseSeriesSpec(
        "SYNTHNDX",
        "https://example.invalid/g.csv",
        "USD.EQ.INDEX.SYN.1D.LEVEL",
        "1D",
        "d",
        format="fred_graph",
    )
    text = (
        Path(__file__).parent / "fixtures" / "fred_graph" / "SYNTHETIC_fredgraph.csv"
    ).read_text()
    rows = list(parse_history_csv(text, spec, start=date(2024, 1, 1), end=date(2024, 1, 31)))
    assert [(r.as_of.date(), r.value) for r in rows] == [
        (date(2024, 1, 2), 15000.5),
        (date(2024, 1, 5), 14990.25),
    ]
    assert {r.source for r in rows} == {"fred_graph"}
    assert {r.units for r in rows} == {"level"}


def test_parse_rejects_unknown_format() -> None:
    bad = IndexCloseSeriesSpec("XYZ", "u", "USD.EQ.INDEX.XYZ.1D.LEVEL", "1D", "d", format="xls")
    with pytest.raises(RuntimeError, match="unknown index-history format"):
        list(parse_history_csv("", bad, start=date(2024, 1, 1), end=date(2024, 1, 2)))


def test_parse_rejects_missing_symbol_column() -> None:
    bad = IndexCloseSeriesSpec("ABC", "u", "USD.EQ.INDEX.ABC.1D.LEVEL", "1D", "d")
    with pytest.raises(RuntimeError, match="no column"):
        list(
            parse_history_csv(
                _FIXTURE.read_text(), bad, start=date(2024, 1, 1), end=date(2024, 12, 31)
            )
        )


def test_adapter_reads_file_override_without_network() -> None:
    adapter = IndexClosesAdapter(file_overrides={"XYZ": _FIXTURE})
    rows = adapter.fetch_series([_SPEC], date(2024, 2, 1), date(2023, 12, 1))
    assert len(rows) == 4


def test_file_overrides_read_only_the_overridden_series() -> None:
    other = IndexCloseSeriesSpec(
        "NET", "https://example.invalid/NET.csv", "USD.EQ.INDEX.NET.1D.LEVEL", "1D", "d"
    )
    adapter = IndexClosesAdapter(file_overrides={"XYZ": _FIXTURE})
    rows = adapter.fetch_series([_SPEC, other], date(2024, 2, 1), date(2023, 12, 1))
    assert {r.vendor_id for r in rows} == {"XYZ"}


async def test_default_fetcher_routes_index_closes_file_override() -> None:
    # The real config's vendor id is RUT; feed it the synthetic file under
    # that id (column name XYZ != RUT -> series skipped with a warning). The
    # other configured series are NOT fetched (an offline run stays offline).
    rows = await fetch_quotes_default(
        {"index_closes"},
        date(2024, 2, 1),
        date(2024, 1, 1),
        index_close_files={"RUT": _FIXTURE},
    )
    assert rows == []


def test_cli_file_flag_needs_vendor_prefix_with_several_series(tmp_path: Path) -> None:
    args = build_parser().parse_args(
        [
            "backfill",
            "--source",
            "index_closes",
            "--start-date",
            "2026-10-22",
            "--as-of",
            "2026-10-22",
            "--file",
            f"NASDAQ100={tmp_path / 'f.csv'}",
        ]
    )
    assert _parse_files(args.files) == {"NASDAQ100": tmp_path / "f.csv"}
    assert _parse_files(["RUT=/x.csv"]) == {"RUT": Path("/x.csv")}
    assert _parse_files(None) is None
    with pytest.raises(RuntimeError, match="prefix the vendor id"):
        _parse_files([str(tmp_path / "f.csv")])
