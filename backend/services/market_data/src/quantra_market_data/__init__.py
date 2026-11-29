"""Quantra market-data read service.

Internal FastAPI app serving the market-data catalogue, series and quote
resolution to the API (``MdClient``) and, through the portal proxy, to the
browser. It only reads; ingestion lives in ``services/md_ingester``.
"""

from importlib.metadata import PackageNotFoundError
from importlib.metadata import version as _distribution_version

try:
    __version__ = _distribution_version("quantra-market-data")
except PackageNotFoundError:  # imported from a source tree that is not installed
    __version__ = "0.0.0"

from quantra_market_data.app import create_app

__all__ = ["__version__", "create_app"]
