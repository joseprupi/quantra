"""Request guards that protect a local, single-user install from web pages.

The default install has no login: whoever can send a request to the API is
the (only) user. Two classes of request must therefore be refused even
when they come from the user's own browser:

* **Cross-site writes.** A page on another site can send a "simple"
  request (a form post, a ``fetch`` with ``mode: "no-cors"`` and a
  ``text/plain`` or missing ``Content-Type``) to ``http://localhost``.
  Browsers attach an ``Origin`` header to such requests; a state-changing
  request whose ``Origin`` is not the API's own origin (and not a
  configured trusted origin) is refused with 403 ``cross_origin_refused``.
* **DNS rebinding.** A page served from an attacker's domain that resolves
  to 127.0.0.1 is same-origin with the API from the browser's point of
  view, but its requests carry the attacker's host name. Requests whose
  ``Host`` is a dotted host name that is not configured are refused with
  403 ``host_not_allowed``. IP literals and single-label names
  (``localhost``, ``orchestrator``) cannot be rebound and are accepted.

Also here: a request-body size limit (413 ``payload_too_large``) and a
per-group concurrency limit for the expensive tool routes (429
``too_many_requests`` with ``Retry-After``), so one client cannot exhaust
memory or all engine workers.

All guards are plain ASGI middleware so they also run for requests that
match no route.
"""

from __future__ import annotations

import ipaddress
import json
from collections.abc import Callable, Iterable
from typing import Any, Final
from urllib.parse import urlsplit

from starlette.types import ASGIApp, Message, Receive, Scope, Send

from quantra_common.logging import REQUEST_ID_STATE_KEY

_SAFE_METHODS: Final[frozenset[str]] = frozenset({"GET", "HEAD", "OPTIONS"})


def _header(scope: Scope, name: bytes) -> str | None:
    for key, value in scope.get("headers", []):
        if key.lower() == name:
            try:
                return str(value.decode("latin-1"))
            except UnicodeDecodeError:
                return None
    return None


async def _send_error(
    scope: Scope,
    send: Send,
    *,
    status: int,
    code: str,
    message: str,
    headers: Iterable[tuple[bytes, bytes]] = (),
) -> None:
    state = scope.get("state")
    request_id = state.get(REQUEST_ID_STATE_KEY) if isinstance(state, dict) else None
    body: dict[str, Any] = {"error": message, "code": code}
    if isinstance(request_id, str):
        body["request_id"] = request_id
    payload = json.dumps(body).encode()
    await send(
        {
            "type": "http.response.start",
            "status": status,
            "headers": [
                (b"content-type", b"application/json"),
                (b"content-length", str(len(payload)).encode()),
                *headers,
            ],
        }
    )
    await send({"type": "http.response.body", "body": payload})


def _split_host(value: str) -> str:
    """Host name of a ``Host`` header value (port and IPv6 brackets removed)."""

    value = value.strip().lower()
    if value.startswith("["):
        end = value.find("]")
        return value[1:end] if end > 0 else value
    return value.rsplit(":", 1)[0] if value.count(":") == 1 else value


def _is_ip_literal(host: str) -> bool:
    try:
        ipaddress.ip_address(host)
    except ValueError:
        return False
    return True


def host_is_allowed(host_header: str | None, allowed: frozenset[str]) -> bool:
    """``True`` when a ``Host`` value cannot be a rebinding attack (or is configured)."""

    if "*" in allowed:
        return True
    if not host_header:
        return True  # HTTP/1.0 clients; browsers always send Host
    host = _split_host(host_header).rstrip(".")
    if host in allowed or _is_ip_literal(host):
        return True
    if "." not in host:
        return True  # localhost, container names: not resolvable by an attacker
    return host.endswith(".localhost")


def _origin_matches(origin: str, host_header: str | None, trusted: frozenset[str]) -> bool:
    if origin in trusted:
        return True
    if origin == "null" or not host_header:
        return False
    parts = urlsplit(origin)
    origin_host = parts.netloc.lower()
    if not origin_host:
        return False
    host = host_header.strip().lower()
    if origin_host == host:
        return True
    # A default port may be explicit on one side only.
    default = {"http": "80", "https": "443"}.get(parts.scheme or "")
    if default is not None:
        return origin_host == f"{host}:{default}" or f"{origin_host}:{default}" == host
    return False


class RequestGuardMiddleware:
    """Host allowlist + same-origin check for state-changing requests."""

    def __init__(
        self,
        app: ASGIApp,
        *,
        allowed_hosts: Iterable[str],
        trusted_origins: Iterable[str],
    ) -> None:
        self._app = app
        self._allowed_hosts = frozenset(h.strip().lower() for h in allowed_hosts if h.strip())
        self._trusted_origins = frozenset(o.strip() for o in trusted_origins if o.strip())

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self._app(scope, receive, send)
            return
        host = _header(scope, b"host")
        if not host_is_allowed(host, self._allowed_hosts):
            await _send_error(
                scope,
                send,
                status=403,
                code="host_not_allowed",
                message=(
                    f"Host {host!r} is not allowed. Add it to ALLOWED_HOSTS to serve the "
                    "API under that name."
                ),
            )
            return
        method = str(scope.get("method", "GET")).upper()
        origin = _header(scope, b"origin")
        if (
            method not in _SAFE_METHODS
            and origin is not None
            and not _origin_matches(origin, host, self._trusted_origins)
        ):
            await _send_error(
                scope,
                send,
                status=403,
                code="cross_origin_refused",
                message=(
                    f"Cross-origin {method} from {origin!r} refused. Add the origin to "
                    "TRUSTED_ORIGINS if this client is yours."
                ),
            )
            return
        await self._app(scope, receive, send)


class _BodyTooLargeError(Exception):
    pass


class BodySizeLimitMiddleware:
    """Refuse request bodies larger than ``max_bytes`` (413 ``payload_too_large``).

    Checks ``Content-Length`` up front and counts streamed chunks, so a
    chunked upload is cut off as soon as it crosses the limit.
    """

    def __init__(self, app: ASGIApp, *, max_bytes: int) -> None:
        self._app = app
        self._max = max_bytes

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self._app(scope, receive, send)
            return
        declared = _header(scope, b"content-length")
        if declared is not None and declared.strip().isdigit() and int(declared) > self._max:
            await self._too_large(scope, send)
            return
        received = 0
        started = False

        async def _receive() -> Message:
            nonlocal received
            message = await receive()
            if message.get("type") == "http.request":
                received += len(message.get("body", b""))
                if received > self._max:
                    raise _BodyTooLargeError
            return message

        async def _send(message: Message) -> None:
            nonlocal started
            if message.get("type") == "http.response.start":
                started = True
            await send(message)

        try:
            await self._app(scope, _receive, _send)
        except _BodyTooLargeError:
            if not started:
                await self._too_large(scope, send)

    async def _too_large(self, scope: Scope, send: Send) -> None:
        await _send_error(
            scope,
            send,
            status=413,
            code="payload_too_large",
            message=f"Request body larger than {self._max} bytes.",
        )


RouteMatcher = Callable[[str, str], str | None]
"""``(method, path) -> group name`` for limited routes, ``None`` otherwise."""


class ConcurrencyLimitMiddleware:
    """At most ``limit`` requests of one group in flight; extra ones get 429.

    Applied to the routes that hold an engine worker for seconds (vol-surface
    calibration / validation, implied forwards, sheet generation, surface
    sampling). Refusing immediately keeps the remaining engine capacity for
    pricing instead of queueing without bound.
    """

    def __init__(
        self,
        app: ASGIApp,
        *,
        limit: int,
        matcher: RouteMatcher,
        retry_after_s: int = 5,
    ) -> None:
        self._app = app
        self._limit = limit
        self._matcher = matcher
        self._retry_after = str(retry_after_s).encode()
        self._active: dict[str, int] = {}

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self._app(scope, receive, send)
            return
        group = self._matcher(str(scope.get("method", "")), str(scope.get("path", "")))
        if group is None:
            await self._app(scope, receive, send)
            return
        if self._active.get(group, 0) >= self._limit:
            await _send_error(
                scope,
                send,
                status=429,
                code="too_many_requests",
                message=(
                    f"{self._limit} {group} request(s) are already running; retry in a few seconds."
                ),
                headers=[(b"retry-after", self._retry_after)],
            )
            return
        self._active[group] = self._active.get(group, 0) + 1
        try:
            await self._app(scope, receive, send)
        finally:
            self._active[group] -= 1


_HEAVY_PREFIXES: Final[tuple[tuple[str, str], ...]] = (
    ("/v1/calibrate-", "calibration"),
    ("/v1/validate-vol-surface", "calibration"),
    ("/v1/option-sheets/generate", "sheet generation"),
    ("/v1/vol-surfaces/sample", "surface sampling"),
)


def heavy_route_group(method: str, path: str) -> str | None:
    """The concurrency group of an expensive tool route, else ``None``."""

    if method.upper() != "POST":
        return None
    for prefix, group in _HEAVY_PREFIXES:
        if path.startswith(prefix):
            return group
    return None


__all__ = [
    "BodySizeLimitMiddleware",
    "ConcurrencyLimitMiddleware",
    "RequestGuardMiddleware",
    "heavy_route_group",
    "host_is_allowed",
]
