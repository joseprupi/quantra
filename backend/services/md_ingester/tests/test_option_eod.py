"""Option end-of-day file loader (``option-eod``).

Only the SYNTHETIC 10-row fixture is used (invented underlyings and values);
no licensed market data lives in the repository.
"""

from __future__ import annotations

from datetime import date
from decimal import Decimal
from pathlib import Path

import pytest

from quantra_md_ingester.cli import build_parser
from quantra_md_ingester.option_eod import (
    COLUMNS,
    OptionEodFileError,
    load_option_eod_file,
    parse_option_eod_csv,
)

_FIXTURE = Path(__file__).parent / "fixtures" / "option_eod" / "SYNTHETIC_option_eod_2099-01-02.csv"
_MIGRATION = (
    Path(__file__).resolve().parents[3]
    / "migrations"
    / "alembic"
    / "versions"
    / "md"
    / "0011_option_eod_quotes.py"
)


def test_parse_types_the_synthetic_fixture() -> None:
    rows = list(parse_option_eod_csv(_FIXTURE))
    assert len(rows) == 10
    first = rows[0]
    assert set(first) == set(COLUMNS)
    assert first["quote_date"] == date(2099, 1, 2)
    assert first["expiration"] == date(2099, 2, 20)
    assert first["strike"] == Decimal("95.000")
    assert first["option_type"] == "C"
    assert isinstance(first["bid_size_eod"], int)
    assert isinstance(first["open_interest"], int)
    assert first["bid_eod"] == Decimal("1.2000")
    assert first["delivery_code"] is None
    assert rows[-1]["delivery_code"] == "X"


async def test_dry_run_reports_rows_per_underlying() -> None:
    res = await load_option_eod_file(engine=None, path=_FIXTURE, order_ref="1", dry_run=True)
    assert res.rows == 10
    assert res.quote_dates == ["2099-01-02"]
    assert res.rows_per_underlying == {"^SYNA": 6, "^SYNB": 4}


def _with_second_day(tmp_path: Path) -> Path:
    lines = _FIXTURE.read_text().splitlines()
    lines[-1] = lines[-1].replace("2099-01-02", "2099-01-03", 1)
    out = tmp_path / "two_days.csv"
    out.write_text("\n".join(lines) + "\n")
    return out


async def test_refuses_multi_day_file_unless_allowed(tmp_path: Path) -> None:
    path = _with_second_day(tmp_path)
    with pytest.raises(OptionEodFileError, match="allow-multi-day"):
        await load_option_eod_file(engine=None, path=path, order_ref=None, dry_run=True)
    res = await load_option_eod_file(
        engine=None, path=path, order_ref=None, allow_multi_day=True, dry_run=True
    )
    assert res.quote_dates == ["2099-01-02", "2099-01-03"]


async def test_rejects_duplicate_primary_key(tmp_path: Path) -> None:
    lines = _FIXTURE.read_text().splitlines()
    path = tmp_path / "dupe.csv"
    path.write_text("\n".join([*lines, lines[1]]) + "\n")
    with pytest.raises(OptionEodFileError, match="duplicate"):
        await load_option_eod_file(engine=None, path=path, order_ref=None, dry_run=True)


def test_rejects_bad_option_type(tmp_path: Path) -> None:
    lines = _FIXTURE.read_text().splitlines()
    lines[1] = lines[1].replace(",C,", ",Z,", 1)
    path = tmp_path / "bad.csv"
    path.write_text("\n".join(lines) + "\n")
    with pytest.raises(OptionEodFileError, match="option_type"):
        list(parse_option_eod_csv(path))


def test_rejects_missing_columns(tmp_path: Path) -> None:
    path = tmp_path / "short.csv"
    path.write_text("underlying_symbol,quote_date\n^SYNA,2099-01-02\n")
    with pytest.raises(OptionEodFileError, match="missing columns"):
        list(parse_option_eod_csv(path))


def test_cli_parses_option_eod() -> None:
    args = build_parser().parse_args(["option-eod", "--file", "f.csv", "--order-ref", "ORDER-0001"])
    assert args.command == "option-eod"
    assert args.file == Path("f.csv")
    assert args.order_ref == "ORDER-0001"
    assert args.allow_multi_day is False


def test_migration_keeps_the_table_off_public_surfaces() -> None:
    src = _MIGRATION.read_text()
    assert "REVOKE ALL ON {_TABLE} FROM PUBLIC, md_ro, md_rw" in src
    # The optional reader tenant is granted only when its role exists.
    assert "if tenant:" in src
    code = "\n".join(
        line for line in src.split('"""', 2)[2].splitlines() if not line.strip().startswith("#")
    )
    assert "app_rw" not in code
    assert "app_ro" not in code
    assert "canonical_ids" not in code
    assert "CREATE VIEW" not in code.upper()
