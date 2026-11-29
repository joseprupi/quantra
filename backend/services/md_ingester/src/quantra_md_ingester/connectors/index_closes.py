"""Public index-close connector (``index_closes`` source).

Keyless daily index closes from two public CSV layouts, one per series
(``format`` in the config):

* ``index_history`` (default): an exchange's open daily index-history file
  (header ``DATE,<SYMBOL>``, dates ``MM/DD/YYYY``). The URLs are in
  ``configs/index_closes/us_indices.json``.
* ``fred_graph``: FRED's public graph download
  (``https://fred.stlouisfed.org/graph/fredgraph.csv?id=<SERIES>``; header
  ``observation_date,<SERIES>``, ISO dates, ``.`` / empty = no value). Needs no
  ``FRED_API_KEY`` (unlike the ``fred`` source, which uses the keyed API).
  Provenance ``source`` = ``fred_graph``.

Index levels are the intellectual property of their index providers; this
source is opt-in (it runs only when ``--source index_closes`` is named) and
its terms are described in the market-data sources documentation.

Each file holds the full history (FRED: the graph default window), so one
download serves any window; the adapter filters rows to ``[start_date, as_of]``.
``file_overrides`` maps a vendor id to a local copy of the CSV for offline runs
(CLI ``--file``); when overrides are given ONLY the overridden series are read
(an offline run never reaches the network). Index levels are stored verbatim
(``units='level'``).
"""

from __future__ import annotations

import csv
import io
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, date, datetime
from pathlib import Path
from typing import Final
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

from quantra_common.logging import get_logger
from quantra_md_ingester.connectors._http import user_agent
from quantra_md_ingester.models import QuoteRecord

logger = get_logger(__name__)

SOURCE: Final[str] = "index_closes"
FRED_GRAPH_SOURCE: Final[str] = "fred_graph"
INDEX_HISTORY_FORMAT: Final[str] = "index_history"
FORMATS: Final[frozenset[str]] = frozenset({INDEX_HISTORY_FORMAT, "fred_graph"})


@dataclass(frozen=True, slots=True)
class IndexCloseSeriesSpec:
    vendor_id: str
    url: str
    canonical_id: str
    tenor: str
    description: str
    format: str = INDEX_HISTORY_FORMAT


class IndexClosesAdapter:
    """Pull index closes from public daily index-history CSVs."""

    def __init__(
        self,
        timeout_seconds: int = 30,
        file_overrides: Mapping[str, Path] | None = None,
    ) -> None:
        self.timeout_seconds = timeout_seconds
        self.file_overrides = dict(file_overrides or {})
        # Per-series failures of the last ``fetch_series`` call.
        self.errors: list[dict[str, str]] = []

    def fetch_series(
        self,
        specs: Sequence[IndexCloseSeriesSpec],
        as_of: date,
        start_date: date | None = None,
    ) -> list[QuoteRecord]:
        if len(specs) == 0:
            msg = "No index-close series provided"
            raise RuntimeError(msg)
        start = start_date or as_of
        if self.file_overrides:
            specs = [s for s in specs if s.vendor_id in self.file_overrides]
        out: list[QuoteRecord] = []
        self.errors = []
        for spec in specs:
            try:
                text = self._read(spec)
                rows = list(parse_history_csv(text, spec, start=start, end=as_of))
            except (RuntimeError, OSError) as exc:
                logger.warning(
                    "index_closes.series_skipped", vendor_id=spec.vendor_id, error=str(exc)
                )
                self.errors.append({"canonical_id": spec.canonical_id, "error": str(exc)})
                continue
            out.extend(rows)
        return out

    def _read(self, spec: IndexCloseSeriesSpec) -> str:
        override = self.file_overrides.get(spec.vendor_id)
        if override is not None:
            return override.read_text(encoding="utf-8-sig")
        request = Request(spec.url, headers={"User-Agent": user_agent()})  # noqa: S310 - HTTPS
        try:
            with urlopen(request, timeout=self.timeout_seconds) as response:  # noqa: S310
                return bytes(response.read()).decode("utf-8-sig")
        except (HTTPError, URLError) as exc:
            msg = f"index history request failed for {spec.vendor_id}: {exc}"
            raise RuntimeError(msg) from exc


def parse_history_csv(
    text: str,
    spec: IndexCloseSeriesSpec,
    *,
    start: date,
    end: date,
) -> Iterable[QuoteRecord]:
    """Parse a history CSV (``spec.format``) into ``QuoteRecord`` rows in window."""

    if spec.format not in FORMATS:
        msg = f"unknown index-history format {spec.format!r} for {spec.vendor_id}"
        raise RuntimeError(msg)
    fred = spec.format == "fred_graph"
    date_col, date_fmt = ("observation_date", "%Y-%m-%d") if fred else ("DATE", "%m/%d/%Y")
    source = FRED_GRAPH_SOURCE if fred else SOURCE
    reader = csv.DictReader(io.StringIO(text))
    fields = [f.strip() for f in (reader.fieldnames or [])]
    if date_col not in fields:
        msg = f"index history CSV for {spec.vendor_id} has no {date_col} column (got {fields})"
        raise RuntimeError(msg)
    value_col = spec.vendor_id if spec.vendor_id in fields else None
    if value_col is None:
        msg = f"index history CSV has no column {spec.vendor_id!r} (got {fields})"
        raise RuntimeError(msg)
    for row in reader:
        clean = {(k or "").strip(): (v or "").strip() for k, v in row.items()}
        raw_date = clean.get(date_col, "")
        raw_value = clean.get(value_col, "")
        if not raw_date or not raw_value or raw_value == ".":
            continue
        try:
            day = datetime.strptime(raw_date, date_fmt).date()
            value = float(raw_value)
        except ValueError:
            continue
        if day < start or day > end:
            continue
        yield QuoteRecord(
            canonical_id=spec.canonical_id,
            as_of=datetime(day.year, day.month, day.day, tzinfo=UTC),
            value=value,
            source=source,
            vendor_id=spec.vendor_id,
            quality_flags={},
            meta={
                "series_id": spec.vendor_id,
                "series_description": spec.description,
                "source_url": spec.url,
                "vendor_unit": "level",
                "normalized_unit": "level",
                "tenor": spec.tenor,
            },
            units="level",
            description=spec.description,
        )
