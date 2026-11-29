"""Field types that mirror the database checks on ``app.*`` entities.

Every rule the database enforces on a user-supplied value is checked here
first, so a client mistake is answered with ``422 validation_error`` naming
the field instead of reaching Postgres (where it would surface as a
constraint error):

* names: trimmed, non-blank, at most :data:`MAX_NAME_LENGTH` characters;
* text: no NUL character (Postgres ``text`` cannot store it);
* JSON columns: objects / arrays without NUL characters and without
  non-finite numbers (``NaN`` / ``Infinity`` are not JSON and ``jsonb``
  refuses them);
* change reasons: at most :data:`MAX_CHANGE_REASON_LENGTH` characters.

Update models additionally refuse an explicit ``null`` for a column that is
``NOT NULL`` in the database (see :func:`reject_nulls`).
"""

from __future__ import annotations

import math
from collections.abc import Iterable
from typing import Annotated, Any

from pydantic import AfterValidator, BeforeValidator, Field

MAX_NAME_LENGTH = 300
MAX_CHANGE_REASON_LENGTH = 500
_MAX_JSON_DEPTH = 64


def _no_nul(value: str) -> str:
    if "\x00" in value:
        msg = "must not contain the NUL character (\\u0000)"
        raise ValueError(msg)
    return value


def _clean_name(value: str) -> str:
    value = _no_nul(value).strip()
    if not value:
        msg = "must not be blank"
        raise ValueError(msg)
    if len(value) > MAX_NAME_LENGTH:
        msg = f"must be at most {MAX_NAME_LENGTH} characters"
        raise ValueError(msg)
    return value


def check_json_value(value: Any, *, path: str = "", depth: int = 0) -> None:  # noqa: ANN401 -- arbitrary JSON
    """Raise ``ValueError`` when ``value`` cannot be stored in a ``jsonb`` column."""

    if depth > _MAX_JSON_DEPTH:
        msg = f"nesting deeper than {_MAX_JSON_DEPTH} levels at {path or '$'}"
        raise ValueError(msg)
    if isinstance(value, float):
        if not math.isfinite(value):
            msg = f"non-finite number at {path or '$'} (NaN / Infinity are not JSON)"
            raise ValueError(msg)
    elif isinstance(value, str):
        if "\x00" in value:
            msg = f"NUL character (\\u0000) in a string at {path or '$'}"
            raise ValueError(msg)
    elif isinstance(value, dict):
        for key, item in value.items():
            if isinstance(key, str) and "\x00" in key:
                msg = f"NUL character (\\u0000) in a key at {path or '$'}"
                raise ValueError(msg)
            check_json_value(item, path=f"{path}.{key}", depth=depth + 1)
    elif isinstance(value, list):
        for index, item in enumerate(value):
            check_json_value(item, path=f"{path}[{index}]", depth=depth + 1)


def _json_ok(value: Any) -> Any:  # noqa: ANN401 -- arbitrary JSON
    check_json_value(value)
    return value


EntityName = Annotated[str, AfterValidator(_clean_name)]
"""A trimmed, non-blank, NUL-free name (the ``name_nonempty`` checks)."""

Text = Annotated[str, AfterValidator(_no_nul)]
"""Free text without NUL characters."""

JsonObject = Annotated[dict[str, Any], AfterValidator(_json_ok)]
"""A JSON object storable in ``jsonb`` (no NUL, no NaN / Infinity)."""

JsonObjectList = Annotated[list[dict[str, Any]], AfterValidator(_json_ok)]
"""A JSON array of objects storable in ``jsonb``."""

StrList = Annotated[list[Text], Field(min_length=1)]

FiniteFloat = Annotated[float, Field(allow_inf_nan=False)]


def _clean_reason(value: Any) -> Any:  # noqa: ANN401 -- pre-validation input
    if isinstance(value, str):
        value = value.strip()
        return value or None
    return value


ChangeReason = Annotated[
    str | None,
    BeforeValidator(_clean_reason),
    AfterValidator(lambda v: _no_nul(v) if isinstance(v, str) else v),
    Field(default=None, max_length=MAX_CHANGE_REASON_LENGTH),
]
"""An optional audit-trail reason (trimmed; blank means none)."""


def reject_nulls(data: Any, not_null: Iterable[str]) -> Any:  # noqa: ANN401 -- raw model input
    """``mode="before"`` helper for Update models: refuse ``null`` on NOT NULL columns.

    A PATCH that omits a field leaves it unchanged; a PATCH that sends
    ``null`` for a column the database declares ``NOT NULL`` is a client
    error, reported per field.
    """

    if isinstance(data, dict):
        bad = sorted(key for key in not_null if key in data and data[key] is None)
        if bad:
            msg = f"null is not allowed for: {', '.join(bad)} (omit a field to leave it unchanged)"
            raise ValueError(msg)
    return data


__all__ = [
    "MAX_CHANGE_REASON_LENGTH",
    "MAX_NAME_LENGTH",
    "ChangeReason",
    "EntityName",
    "FiniteFloat",
    "JsonObject",
    "JsonObjectList",
    "StrList",
    "Text",
    "check_json_value",
    "reject_nulls",
]
