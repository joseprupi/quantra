"""Quantra market-data ingester.

Command-line jobs that write market data into the ``md.*`` schema
(``md.canonical_ids``, ``md.vendor_mappings``, ``md.quote_points``,
``md.snapshots``, ``md.snapshot_quotes``, ``md.ingestion_log``). Always off
the request path. Connections use :func:`quantra_common.db.make_md_engine`
with ``role="rw"``, the ``md_rw`` pool.
"""

from __future__ import annotations

from importlib.metadata import PackageNotFoundError
from importlib.metadata import version as _distribution_version

try:
    __version__ = _distribution_version("quantra-md-ingester")
except PackageNotFoundError:  # imported from a source tree that is not installed
    __version__ = "0.0.0"
