"""Global exception handlers + structured error contract.

The orchestrator's external surface returns the same JSON envelope for
every error path: ``{error, code, request_id}`` (with an optional
``details`` field). This module centralises both the envelope and the
handlers wired into the FastAPI app by ``register_exception_handlers``:

1. ``RequestValidationError`` (FastAPI / pydantic input validation) -> 422
2. ``StarletteHTTPException`` (anything raised via ``HTTPException``)
3. ``sqlalchemy`` integrity / data errors (a value the database refuses)
   -> 409 or 422 with the constraint or SQLSTATE in ``details``, never 500
4. ``Exception`` (catch-all) -> 500 ``internal_error``, always with the
   request id in the body AND the ``X-Request-Id`` response header, so a
   user can quote it and the administrator can find the log line.

Request-ID resolution preference (highest first):

1. ``request.state.request_id`` -- stored by ``RequestIdMiddleware`` in
   the ASGI scope; still readable from the catch-all handler, which runs
   in Starlette's outer error middleware after the request-id middleware
   has returned.
2. ``structlog.contextvars`` -- where ``RequestIdMiddleware`` binds it
   for in-request log lines.
3. A freshly generated id (the handler then still has something to return
   and log).

Other modules (pricing routes, tool routes) can call
:func:`request_id_for` to obtain the same id for an error stage or a
failure row without depending on the middleware internals.
"""

from __future__ import annotations

import json
import uuid
from collections.abc import Awaitable, Callable
from http import HTTPStatus
from typing import Any, cast

import structlog
from fastapi import FastAPI, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from sqlalchemy.exc import DBAPIError
from starlette.exceptions import HTTPException as StarletteHTTPException

from quantra_common.logging import REQUEST_ID_STATE_KEY
from quantra_common.settings import Settings
from quantra_orchestrator.pricing.error_table import error_type_for
from quantra_orchestrator.schemas import ErrorResponse

_log = structlog.get_logger(__name__)

_HandlerSig = Callable[[Request, Exception], Awaitable[JSONResponse]]


def _current_request_id_from_contextvars() -> str | None:
    ctx = structlog.contextvars.get_contextvars()
    value = ctx.get("request_id")
    return value if isinstance(value, str) else None


def request_id_for(request: Request) -> str:
    """The request id of ``request``, as the response header carries it.

    Reads the value ``RequestIdMiddleware`` stored on the request state;
    falls back to the structlog binding, then to a new id (stored on the
    state so repeated calls agree).
    """

    state_value = getattr(request.state, REQUEST_ID_STATE_KEY, None)
    if isinstance(state_value, str) and state_value:
        return state_value
    bound = _current_request_id_from_contextvars()
    if bound:
        return bound
    fresh = uuid.uuid4().hex
    setattr(request.state, REQUEST_ID_STATE_KEY, fresh)
    return fresh


INTERNAL_ERROR_CODE = "internal_error"
_INTERNAL_ERROR_MESSAGE = (
    "Internal server error. Quote the request id when reporting it; the server log has the details."
)


def internal_error_for_trace(exc: BaseException) -> HTTPException:
    """The 500 envelope a route records in its trace / failure row for ``exc``.

    Routes that record an ``error`` stage (or a pricing-history failure row)
    for ``HTTPException`` call this for any other exception, record the
    result, then re-raise the ORIGINAL exception so the catch-all handler
    logs it and answers 500 with the request id::

        except HTTPException as exc:
            record_error_stage(trace, exc)
            raise
        except Exception as exc:
            record_error_stage(trace, internal_error_for_trace(exc))
            raise
    """

    out = HTTPException(status_code=500, detail=_INTERNAL_ERROR_MESSAGE)
    out.code = INTERNAL_ERROR_CODE  # type: ignore[attr-defined]
    out.details = [{"exception": type(exc).__name__}]  # type: ignore[attr-defined]
    return out


def _resolve_request_id(request: Request, header_name: str) -> str:
    del header_name  # the middleware owns header parsing and validation
    return request_id_for(request)


def _envelope(
    *,
    error: str,
    code: str,
    request_id: str | None,
    details: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    payload = ErrorResponse(
        error=error,
        code=code,
        request_id=request_id,
        details=details,
        error_type=error_type_for(code),
    )
    return payload.model_dump(exclude_none=True)


# ``input`` is echoed back to help the caller find the offending value; a
# large or non-JSON value (raw request bytes when the body was not JSON, a
# whole multi-megabyte document) is dropped instead.
_MAX_ECHOED_INPUT_CHARS = 1000


def _json_safe_input(value: Any) -> tuple[bool, Any]:  # noqa: ANN401 -- arbitrary echoed input
    try:
        dumped = json.dumps(value, allow_nan=False)
    except (TypeError, ValueError):
        return False, None
    if len(dumped) > _MAX_ECHOED_INPUT_CHARS:
        return False, None
    return True, value


def _sanitise_validation_error(err: dict[str, Any]) -> dict[str, Any]:
    """Make one pydantic v2 error entry JSON-serialisable.

    pydantic v2 may attach a raw ``ValueError`` to ``err["ctx"]["error"]``
    when an ``@model_validator`` raises, and puts the raw request ``bytes``
    in ``input`` when the body was not parsed as JSON (``text/plain``, a
    form, no ``Content-Type``). Non-scalar ``ctx`` values become their
    ``str(...)``; an ``input`` that is not JSON (or too large) is dropped.
    ``loc`` entries are coerced to ``str`` / ``int``.
    """

    out = dict(err)
    raw_ctx = out.get("ctx")
    if isinstance(raw_ctx, dict):
        out["ctx"] = {
            key: (value if isinstance(value, (str, int, float, bool, type(None))) else str(value))
            for key, value in raw_ctx.items()
        }
    if "input" in out:
        ok, safe = _json_safe_input(out["input"])
        if ok:
            out["input"] = safe
        else:
            out.pop("input")
    loc = out.get("loc")
    if isinstance(loc, (list, tuple)):
        out["loc"] = [part if isinstance(part, (str, int)) else str(part) for part in loc]
    out.pop("url", None)
    return out


def _make_validation_handler(header_name: str) -> _HandlerSig:
    async def _handle_validation_error(request: Request, exc: Exception) -> JSONResponse:
        assert isinstance(exc, RequestValidationError), exc  # nosec B101
        details = [_sanitise_validation_error(err) for err in exc.errors()]
        return JSONResponse(
            status_code=HTTPStatus.UNPROCESSABLE_ENTITY,
            content=_envelope(
                error="Request validation failed.",
                code="validation_error",
                request_id=_resolve_request_id(request, header_name),
                details=details,
            ),
        )

    return _handle_validation_error


def _coerce_details(value: Any) -> list[dict[str, Any]] | None:  # noqa: ANN401 -- runtime branch
    """Validate an optional ``details`` attribute on an HTTPException.

    Accepted shapes:

    * ``None`` / missing → omit ``details`` from the envelope.
    * ``list[dict[str, Any]]`` → forward verbatim.

    Anything else is dropped silently — the envelope contract treats
    ``details`` as best-effort context, not a structural promise.
    """

    if value is None:
        return None
    if isinstance(value, list) and all(isinstance(item, dict) for item in value):
        return [cast(dict[str, Any], item) for item in value]
    return None


def _make_http_handler(header_name: str) -> _HandlerSig:
    async def _handle_http_exception(request: Request, exc: Exception) -> JSONResponse:
        assert isinstance(exc, StarletteHTTPException), exc  # nosec B101
        status = exc.status_code
        detail = exc.detail
        message = detail if isinstance(detail, str) and detail else HTTPStatus(status).phrase
        headers = exc.headers or None
        # ``HTTPException`` subclasses may pin a stable ``code`` token
        # via a class attribute (see e.g. ``UnauthenticatedError`` in
        # ``quantra_orchestrator.auth.dependencies``). Fall back to the
        # generic ``http_<status>`` token when none is provided so legacy
        # call sites keep working unchanged.
        custom_code = getattr(exc, "code", None)
        code = custom_code if isinstance(custom_code, str) and custom_code else f"http_{status}"
        # ``details`` is symmetric with ``code``: per-product routes
        # attach structured context (e.g. the
        # assembled engine request) so whoever inspects the structured-error
        # envelope can see which stage the request reached before
        # failing. Routes set it as an instance attribute on the
        # raised exception; the contract on the envelope side stays
        # ``list[dict[str, Any]]`` so the OpenAPI schema doesn't have
        # to widen.
        details = _coerce_details(getattr(exc, "details", None))
        return JSONResponse(
            status_code=status,
            content=_envelope(
                error=message,
                code=code,
                request_id=_resolve_request_id(request, header_name),
                details=details,
            ),
            headers=headers,
        )

    return _handle_http_exception


def _make_unexpected_handler(header_name: str) -> _HandlerSig:
    async def _handle_unexpected_error(request: Request, exc: Exception) -> JSONResponse:
        request_id = _resolve_request_id(request, header_name)
        # Re-bind so the log line is tagged even if the surrounding
        # middleware has already torn down its own contextvars binding.
        structlog.contextvars.bind_contextvars(request_id=request_id)
        _log.exception(
            "orchestrator.unhandled_exception",
            method=request.method,
            path=request.url.path,
            exc_type=type(exc).__name__,
        )
        return JSONResponse(
            status_code=HTTPStatus.INTERNAL_SERVER_ERROR,
            content=_envelope(
                error=_INTERNAL_ERROR_MESSAGE,
                code=INTERNAL_ERROR_CODE,
                request_id=request_id,
            ),
            headers={header_name: request_id},
        )

    return _handle_unexpected_error


# SQLSTATE classes (PostgreSQL appendix A) -> (HTTP status, code, message).
_SQLSTATE_MAP: dict[str, tuple[int, str, str]] = {
    "23505": (409, "conflict", "The value conflicts with an existing row."),
    "23514": (422, "constraint_violation", "A value is outside the allowed set or range."),
    "23502": (422, "constraint_violation", "A required value is missing (null)."),
    "23503": (422, "reference_not_found", "A referenced row does not exist."),
}
# Class 22 = data exception: invalid text representation, numeric value out of
# range, a NUL character, an untranslatable character, bad date/time, ...
_DATA_EXCEPTION_CLASS = "22"


def _db_error_attrs(exc: DBAPIError) -> dict[str, str]:
    """SQLSTATE + constraint / column / table names from a driver error."""

    out: dict[str, str] = {}
    orig = exc.orig
    for source in (orig, getattr(orig, "__cause__", None)):
        if source is None:
            continue
        for attr, key in (
            ("sqlstate", "sqlstate"),
            ("pgcode", "sqlstate"),
            ("constraint_name", "constraint"),
            ("column_name", "column"),
            ("table_name", "table"),
        ):
            value = getattr(source, attr, None)
            if isinstance(value, str) and value and key not in out:
                out[key] = value
    return out


def classify_db_error(exc: DBAPIError) -> tuple[int, str, str, dict[str, str]] | None:
    """Map a database error caused by the caller's values to ``(status, code, msg, attrs)``.

    Returns ``None`` for errors that are not the caller's fault (connection
    loss, permission, serialisation failures): those stay 500 / 503.
    Exposed so routes that report per-item outcomes (the document importer)
    can produce the same typed reason instead of the driver's message.
    """

    attrs = _db_error_attrs(exc)
    sqlstate = attrs.get("sqlstate", "")
    if sqlstate in _SQLSTATE_MAP:
        status, code, message = _SQLSTATE_MAP[sqlstate]
        if sqlstate == "23503" and (
            attrs.get("column") == "owner_uid" or "owner_uid" in attrs.get("constraint", "")
        ):
            return (
                409,
                "user_not_provisioned",
                "The authenticated user has no profile row yet; call POST /auth/provision first.",
                attrs,
            )
        return status, code, message, attrs
    if sqlstate.startswith(_DATA_EXCEPTION_CLASS):
        return (
            422,
            "invalid_value",
            "A value cannot be stored (invalid characters such as NUL, "
            "a non-finite number, or a number out of range).",
            attrs,
        )
    return None


def _make_db_handler(header_name: str) -> _HandlerSig:
    async def _handle_db_error(request: Request, exc: Exception) -> JSONResponse:
        assert isinstance(exc, DBAPIError), exc  # nosec B101
        classified = classify_db_error(exc)
        if classified is None:
            return await _make_unexpected_handler(header_name)(request, exc)
        status, code, message, attrs = classified
        request_id = _resolve_request_id(request, header_name)
        _log.info(
            "orchestrator.db_error_mapped",
            method=request.method,
            path=request.url.path,
            status=status,
            code=code,
            request_id=request_id,
            **attrs,
        )
        return JSONResponse(
            status_code=status,
            content=_envelope(
                error=message,
                code=code,
                request_id=request_id,
                details=[attrs] if attrs else None,
            ),
            headers={header_name: request_id},
        )

    return _handle_db_error


def register_exception_handlers(app: FastAPI, *, settings: Settings) -> None:
    """Install the three structured-envelope handlers on ``app``.

    ``settings`` is captured so the handlers can read the configured
    request-id header name without re-importing the settings model on
    every request.
    """

    header_name = settings.request_id_header
    app.add_exception_handler(RequestValidationError, _make_validation_handler(header_name))
    app.add_exception_handler(StarletteHTTPException, _make_http_handler(header_name))
    app.add_exception_handler(DBAPIError, _make_db_handler(header_name))
    app.add_exception_handler(Exception, _make_unexpected_handler(header_name))


__all__ = [
    "classify_db_error",
    "internal_error_for_trace",
    "register_exception_handlers",
    "request_id_for",
]
