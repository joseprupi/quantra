"""Switches for public market-data feeds that are off by default.

Bank of England data (the SONIA fixing, the gilt curve and the SONIA OIS
curve) is published by the Bank under its website terms. A default install
does not download it; ``QUANTRA_BOE_DATA=1`` turns on the BoE ingest jobs and
the GBP curve seeded from them. The same switch is read by the ingester (which
sources run) and by the seed script (what gets seeded), so the two never
disagree.
"""

from __future__ import annotations

import os
from collections.abc import Mapping
from typing import Final

BOE_DATA_ENV: Final[str] = "QUANTRA_BOE_DATA"
"""Environment variable that turns the Bank of England feeds on."""

BOE_DATA_OFF_REASON: Final[str] = (
    "Bank of England data is off by default; set QUANTRA_BOE_DATA=1 to load it "
    "(published by the Bank under its website terms)"
)
"""Why a BoE source was skipped (logged and stored in ``md.ingestion_log``)."""

_TRUE: Final[frozenset[str]] = frozenset({"1", "true", "yes", "on"})


def boe_data_enabled(environ: Mapping[str, str] | None = None) -> bool:
    """True when ``QUANTRA_BOE_DATA`` is set to 1 / true / yes / on."""

    env = os.environ if environ is None else environ
    return env.get(BOE_DATA_ENV, "").strip().lower() in _TRUE


__all__ = ["BOE_DATA_ENV", "BOE_DATA_OFF_REASON", "boe_data_enabled"]
