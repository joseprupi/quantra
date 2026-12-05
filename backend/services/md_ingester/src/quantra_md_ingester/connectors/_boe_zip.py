"""Read the workbooks of a Bank of England curve ZIP, one at a time.

The BoE archive ZIPs hold several workbooks by period (``..._2009 to 2015``,
``..._2016 to 2024``, ``..._2025 to present``); older ones use another sheet
layout (the 2009-2015 OIS workbook has no ``4. spot curve`` sheet). One
workbook must never fail the whole source:

* a workbook whose period ends before the window's first year is not read
  (it holds no row the window needs, and it saves parsing ~10 MB);
* a workbook that cannot be read (missing sheet, other layout) is skipped
  with a warning line (``boe.workbook_skipped``) and an entry in the
  adapter's ``errors``;
* only when every workbook in the window failed does the source fail (with
  the first error), so a real outage stays loud.
"""

from __future__ import annotations

import re
import zipfile
from collections.abc import Callable, Sequence
from datetime import date
from typing import Final

from quantra_common.logging import get_logger
from quantra_md_ingester.models import QuoteRecord

logger = get_logger(__name__)

_PERIOD_RE: Final[re.Pattern[str]] = re.compile(r"(\d{4})\s*to\s*(\d{4}|present)", re.IGNORECASE)

Parse = Callable[[bytes, str], list[QuoteRecord]]


def workbook_last_year(name: str) -> int | None:
    """The last year a workbook covers (``None``: up to now or not stated)."""

    match = _PERIOD_RE.search(name)
    if match is None or match.group(2).lower() == "present":
        return None
    return int(match.group(2))


def read_workbooks(
    zf: zipfile.ZipFile,
    names: Sequence[str],
    *,
    start: date,
    parse: Parse,
    errors: list[dict[str, str]],
    source: str,
) -> list[QuoteRecord]:
    """Parse the workbooks ``names`` of ``zf`` that can hold rows from ``start`` on."""

    out: list[QuoteRecord] = []
    tried = 0
    failures: list[str] = []
    for name in names:
        last = workbook_last_year(name)
        if last is not None and last < start.year:
            logger.info(
                "boe.workbook_out_of_window", source=source, workbook=name, window_start=start
            )
            continue
        tried += 1
        try:
            out.extend(parse(zf.read(name), name))
        except Exception as exc:
            text = f"{type(exc).__name__}: {exc}"
            failures.append(text)
            errors.append({"workbook": name, "error": text})
            logger.warning("boe.workbook_skipped", source=source, workbook=name, error=text)
    if tried and len(failures) == tried:
        msg = f"every {source} workbook in the window failed; first error: {failures[0]}"
        raise RuntimeError(msg)
    return out


__all__ = ["read_workbooks", "workbook_last_year"]
