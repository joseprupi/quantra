"""FastAPI auth dependency for the orchestrator.

Two modes (``AUTH_MODE``):

* ``single_user`` — no credential; every request acts as the one local user.
* ``api_key`` — every request carries ``X-API-Key: <key>``, verified with
  ``quantra_common.auth.verify_api_key`` against an injectable
  ``ApiKeyLookup`` (in production ``SqlApiKeyLookup``; in tests, an
  in-memory fake).

``UnauthenticatedError`` carries a class attribute ``code`` so the
shared HTTPException handler in ``quantra_orchestrator.errors`` can
emit the envelope with ``"code": "unauthenticated"`` instead of the
default ``http_401``. We deliberately keep the dependency missing-
credential and invalid-credential outcomes both behind the same
``unauthenticated`` code: the orchestrator must not leak which credential
type the caller supplied (defense against probing).

``get_auth_context`` is the single dependency endpoints declare via
``Depends``. The helper dependency ``get_api_key_lookup`` reads from
``request.app.state`` so the factory can swap it per-app without going
through the module-level ``Settings`` singleton — the same override seam
the settings use.
"""

from __future__ import annotations

from typing import Annotated, Final

import structlog
from fastapi import Depends, Header, HTTPException, Request, status

from quantra_common.auth.context import AuthContext, AuthType
from quantra_common.auth.lookup import ApiKeyLookup, verify_api_key
from quantra_orchestrator.settings import (
    OrchestratorSettings,
    get_orchestrator_settings,
)

_log = structlog.get_logger(__name__)

AUTH_FAILURE_CODE: Final[str] = "unauthenticated"
"""error envelope ``code`` emitted by the 401 handler for any auth failure."""

DEV_BYPASS_UID: Final[str] = "dev-user"
"""Fixed UID of the single user (``AUTH_MODE=single_user``)."""

DEV_BYPASS_EMAIL: Final[str] = "dev@quantra.local"
"""Fixed email of the single user (``AUTH_MODE=single_user``)."""


def _dev_bypass_context() -> AuthContext:
    """Build the fixed principal of the single-user mode.

    Only ever constructed when ``settings.dev_auth_bypass`` is true
    (``AUTH_MODE=single_user``, or the older ``DEV_AUTH_BYPASS=true``).
    Owner scoping behaves exactly as for any other principal.
    """

    return AuthContext(
        auth_type=AuthType.SINGLE_USER,
        uid=DEV_BYPASS_UID,
        email=DEV_BYPASS_EMAIL,
        name="Dev User",
    )


class UnauthenticatedError(HTTPException):
    """401 raised when no valid API key is present.

    The shared HTTPException handler reads the ``code`` class attribute
    and surfaces it in the envelope. Keeping the exception a plain
    ``HTTPException`` subclass means the existing dispatch path lights it
    up without a second handler registration.
    """

    code: Final[str] = AUTH_FAILURE_CODE

    def __init__(self, *, detail: str = "Authentication required.") -> None:
        super().__init__(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail=detail,
            headers={"WWW-Authenticate": "ApiKey"},
        )


def get_api_key_lookup(request: Request) -> ApiKeyLookup | None:
    """Resolve the per-app ``ApiKeyLookup`` from app state, or ``None``.

    Returning ``None`` is a deliberate fail-closed signal: the
    dependency converts it into the same 401 a missing credential would
    produce, so a misconfigured deploy can't accidentally allow API-key
    auth to succeed without a backing store.
    """

    return getattr(request.app.state, "api_key_lookup", None)


async def get_auth_context(
    request: Request,
    x_api_key: Annotated[str | None, Header(alias="X-API-Key")] = None,
    api_key_lookup: ApiKeyLookup | None = Depends(get_api_key_lookup),
    settings: OrchestratorSettings = Depends(get_orchestrator_settings),
) -> AuthContext:
    """Resolve the calling principal or raise ``UnauthenticatedError``.

    Single-user mode returns the one local user. Otherwise
    ``X-API-Key: <key>`` is verified via the per-app ``ApiKeyLookup``; a
    missing or invalid key is a 401 with ``code="unauthenticated"``.

    The function logs a structured ``orchestrator.auth.success`` /
    ``orchestrator.auth.failure`` event so the failure reason is
    observable in logs without leaking it to the response envelope.
    """

    if settings.dev_auth_bypass:
        dev_ctx = _dev_bypass_context()
        # Single-user mode is announced once at start-up; per request it is
        # routine, not a warning.
        _log.debug(
            "orchestrator.auth.single_user",
            method=request.method,
            path=request.url.path,
            uid=dev_ctx.uid,
        )
        return dev_ctx

    ctx, reason = await _try_authenticate(
        x_api_key=x_api_key,
        api_key_lookup=api_key_lookup,
    )
    if ctx is not None:
        _log.info(
            "orchestrator.auth.success",
            method=request.method,
            path=request.url.path,
            auth_type=ctx.auth_type.value,
            uid=ctx.uid,
            api_key_id=ctx.api_key_id,
        )
        return ctx

    _log.info(
        "orchestrator.auth.failure",
        method=request.method,
        path=request.url.path,
        reason=reason,
    )
    raise UnauthenticatedError(detail=_DETAILS[reason])


async def _try_authenticate(
    *,
    x_api_key: str | None,
    api_key_lookup: ApiKeyLookup | None,
) -> tuple[AuthContext | None, str]:
    if x_api_key:
        return await _try_api_key(x_api_key, api_key_lookup)
    return None, "missing_credentials"


async def _try_api_key(
    raw_key: str,
    lookup: ApiKeyLookup | None,
) -> tuple[AuthContext | None, str]:
    if lookup is None:
        return None, "api_key_unavailable"
    ctx = await verify_api_key(raw_key.strip(), lookup)
    if ctx is None:
        return None, "invalid_api_key"
    return ctx, "ok"


_DETAILS: Final[dict[str, str]] = {
    "invalid_api_key": "Invalid or inactive API key.",
    "api_key_unavailable": "Authentication required.",
    "missing_credentials": "Authentication required.",
}


__all__ = [
    "AUTH_FAILURE_CODE",
    "UnauthenticatedError",
    "get_api_key_lookup",
    "get_auth_context",
]
