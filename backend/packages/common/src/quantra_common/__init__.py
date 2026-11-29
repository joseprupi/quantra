"""Shared library for Quantra backend services.

Cross-service building blocks used by the orchestrator, market-data
service, and MD ingester:

- ``auth`` — API-key verification primitives.
- ``db`` — async SQLAlchemy engine factories + Alembic helpers.
- ``engine_client`` — gRPC client surface for the pricing engine and the
  vendored FlatBuffers bindings.
- ``logging`` — structlog configuration shared by every service.
- ``md_client`` — async HTTP client for the internal market-data service.
- ``settings`` — pydantic-settings base shared by service settings classes.
- ``types`` — cross-service pydantic models (``ResolvedQuote``).
"""

from importlib.metadata import PackageNotFoundError
from importlib.metadata import version as _distribution_version

try:
    __version__ = _distribution_version("quantra-common")
except PackageNotFoundError:  # imported from a source tree that is not installed
    __version__ = "0.0.0"
