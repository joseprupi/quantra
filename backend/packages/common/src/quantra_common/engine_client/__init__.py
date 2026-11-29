"""Async client for the pricing engine's gRPC surface.

The pricing engine (quantraserver, github.com/joseprupi/quantraserver) is a
stateless C++ service that speaks gRPC + FlatBuffers over a private
network. This package defines:

- :class:`EngineRpc` — the canonical enumeration of RPC method names that
  match the `.fbs` rpc_service definition, so callers don't pass arbitrary
  strings.
- :class:`EngineClient` — the abstract async surface. Methods take a
  pre-encoded FlatBuffers request body (`bytes`) and return the response
  body (`bytes`). The orchestrator's per-product code is responsible for
  translating pydantic models to/from FlatBuffers using the existing
  schema bindings — that translation is intentionally not in this package.
- :class:`StubEngineClient` — an implementation that raises
  ``NotImplementedError`` for every RPC (no engine configured). The gRPC
  client lives in the orchestrator (``engine/grpc_backend.py``), so this
  shared library has no ``grpcio`` dependency.
- :class:`RetryingEngineClient` — a decorator that wraps any concrete
  client with bounded exponential-backoff retries on transient errors.
"""

from __future__ import annotations

from quantra_common.engine_client.client import (
    EngineClient,
    EngineClientConfig,
    RetryingEngineClient,
    StubEngineClient,
)
from quantra_common.engine_client.errors import (
    EngineClientError,
    EngineOverloadedError,
    EngineRetryableError,
    EngineRpcError,
    EngineTimeoutError,
)
from quantra_common.engine_client.rpcs import EngineRpc
from quantra_common.engine_client.wire_capture import (
    CapturingEngineClient,
    EngineWireRecord,
)

__all__ = [
    "CapturingEngineClient",
    "EngineClient",
    "EngineClientConfig",
    "EngineClientError",
    "EngineOverloadedError",
    "EngineRetryableError",
    "EngineRpc",
    "EngineRpcError",
    "EngineTimeoutError",
    "EngineWireRecord",
    "RetryingEngineClient",
    "StubEngineClient",
]
