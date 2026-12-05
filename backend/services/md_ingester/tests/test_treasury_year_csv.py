"""Treasury connector on the late-2026 site: yearly CSV, and HTML with attributes.

The TextView page now ships ``<tbody data-dfu-textview-table-body></tbody>``
(empty: the browser fills it from an API), so the connector reads the yearly
CSV download. The payloads below copy the live headers of 2026-12-04.
"""

from __future__ import annotations

from datetime import date
from typing import Any

import pytest

from quantra_md_ingester.connectors.treasury import TreasuryAdapter, TreasurySeriesSpec

_CSV = (
    'Date,"1 Mo","1.5 Month","2 Mo","3 Mo","4 Mo","6 Mo","1 Yr","2 Yr","3 Yr","5 Yr",'
    '"7 Yr","10 Yr","20 Yr","30 Yr"\n'
    "12/03/2026,4.29,4.30,4.35,4.34,4.45,4.52,4.71,4.86,4.89,4.92,4.99,5.08,5.47,5.42\n"
    "12/02/2026,4.29,4.31,4.30,4.33,4.45,4.52,4.72,4.86,4.88,4.91,4.98,5.07,5.46,5.42\n"
)

_EMPTY_PAGE = (
    "<html><body><table class=dfu-textview__table data-dfu-textview-table>"
    "<tbody data-dfu-textview-table-body></tbody></table></body></html>"
)

_ATTR_PAGE = """
<table><tbody data-dfu-textview-table-body>
<tr class="odd">
  <td class="views-field views-field-field-tdr-date">
    <time datetime="2026-12-03T12:00:00Z">x</time></td>
  <td class="views-field views-field-field-bc-10year">5.08</td>
</tr>
</tbody></table>
"""


class _Resp:
    def __init__(self, payload: str) -> None:
        self._payload = payload.encode()

    def read(self) -> bytes:
        return self._payload

    def __enter__(self) -> _Resp:
        return self

    def __exit__(self, *exc: object) -> None:
        return None


def _spec(column: str, token: str, cid: str) -> TreasurySeriesSpec:
    return TreasurySeriesSpec(
        page_type="daily_treasury_yield_curve",
        value_class_token=token,
        archive_column=column,
        canonical_id=cid,
        tenor="10Y",
        description="US Treasury par yield 10Y",
    )


def _serve(monkeypatch: pytest.MonkeyPatch, csv: str, html: str) -> list[str]:
    seen: list[str] = []

    def fake(request: Any, timeout: int) -> _Resp:
        url = request.full_url
        seen.append(url)
        return _Resp(csv if "daily-treasury-rates.csv" in url else html)

    monkeypatch.setattr("quantra_md_ingester.connectors.treasury.urlopen", fake)
    return seen


def test_reads_the_yearly_csv(monkeypatch: pytest.MonkeyPatch) -> None:
    seen = _serve(monkeypatch, _CSV, _EMPTY_PAGE)
    adapter = TreasuryAdapter()
    quotes = adapter.fetch_series(
        [_spec("10 yr", "views-field-field-bc-10year", "USD.RATES.UST.OFFICIAL.10Y.YIELD")],
        as_of=date(2026, 12, 3),
        start_date=date(2026, 12, 1),
    )
    ordered = sorted(quotes, key=lambda q: q.as_of)
    assert [q.as_of.date() for q in ordered] == [date(2026, 12, 2), date(2026, 12, 3)]
    assert [q.value for q in ordered] == pytest.approx([0.0507, 0.0508])
    assert adapter.errors == []
    assert any("daily-treasury-rates.csv/2026/all" in u for u in seen)
    assert all("TextView" not in u for u in seen)


def test_html_fallback_accepts_attributes(monkeypatch: pytest.MonkeyPatch) -> None:
    _serve(monkeypatch, "not,a,csv\n", _ATTR_PAGE)
    quotes = TreasuryAdapter().fetch_series(
        [_spec("10 yr", "views-field-field-bc-10year", "USD.RATES.UST.OFFICIAL.10Y.YIELD")],
        as_of=date(2026, 12, 3),
        start_date=date(2026, 12, 3),
    )
    assert [q.value for q in quotes] == [pytest.approx(0.0508)]


def test_empty_page_and_no_csv_is_an_error_not_silence(monkeypatch: pytest.MonkeyPatch) -> None:
    _serve(monkeypatch, "not,a,csv\n", _EMPTY_PAGE)
    adapter = TreasuryAdapter()
    quotes = adapter.fetch_series(
        [_spec("10 yr", "views-field-field-bc-10year", "USD.RATES.UST.OFFICIAL.10Y.YIELD")],
        as_of=date(2026, 12, 3),
        start_date=date(2026, 12, 3),
    )
    assert quotes == []
    assert adapter.errors
    assert "No table rows" in adapter.errors[0]["error"]
