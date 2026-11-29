"""Authentication primitives for Quantra services.

API keys (``X-API-Key: <key>``) are the one credential type; the default
single-user mode needs none. This module exposes the API-key verifier and the
``AuthContext`` carried through FastAPI's request scope. The API-key *lookup* is pluggable (see
``ApiKeyLookup``): the orchestrator provides a database-backed lookup over
its ``app.api_keys`` table.
"""

from __future__ import annotations

from quantra_common.auth.context import ApiKeyRecord, AuthContext, AuthType
from quantra_common.auth.lookup import ApiKeyLookup, verify_api_key

__all__ = [
    "ApiKeyLookup",
    "ApiKeyRecord",
    "AuthContext",
    "AuthType",
    "verify_api_key",
]
