"""``md.canonical_ids`` SERIES CRUD — the structured catalog rows behind the
Quote Book (``canonical_ids`` create / edit / delete / restore, with an
append-only version history in ``md.series_versions``).

This module is the explicit, connector-free SERIES-definition write/read
surface the orchestrator mounts under ``/v1/market-data/series`` so a user
can define / edit / delete a series (its structured metadata) from the app.
The ingester connectors still auto-register the series they ingest; the
user-import path does NOT — it rejects values for a series that has not
been created here first.

Kept in ``md_ingester`` alongside :mod:`quantra_md_ingester.writer` so all
``md.*`` SQL is single-sourced (no MD SQL duplicated in the orchestrator) and
so the module depends only on SQLAlchemy — never the network vendor
connectors / openpyxl import graph the orchestrator must not pull.

Bound parameters rely on ``md_rw``'s pinned ``search_path`` so the table
names are unqualified — identical to :mod:`quantra_md_ingester.writer`.
"""

from __future__ import annotations

import json
from collections.abc import Mapping, Sequence
from typing import Any, Final

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection

# Columns a PATCH may edit — every ``md.canonical_ids`` metadata column
# except the immutable primary key (``canonical_id``) and the DB-managed
# timestamps and deletion mark. Whitelisted so the dynamic UPDATE below can never interpolate
# an attacker-controlled identifier into the SQL text.
EDITABLE_COLUMNS: Final[tuple[str, ...]] = (
    "asset_class",
    "family",
    "instrument",
    "currency",
    "tenor",
    "field",
    "frequency",
    "units",
    "description",
)

# The full projection returned by every read / RETURNING clause, in a stable
# column order the API response model mirrors. Inlined verbatim into each
# static SQL string below (never interpolated from a variable) so the query
# text is a compile-time literal — no user input reaches the SQL grammar.
_COLUMNS: Final[str] = (
    "canonical_id, asset_class, family, instrument, currency, tenor, field, "
    "frequency, units, description, created_at, updated_at, deleted_at, deleted_by"
)

_INSERT_SERIES_SQL: Final[str] = """
    INSERT INTO canonical_ids
      (canonical_id, asset_class, family, instrument, currency, tenor, field,
       frequency, units, description)
    VALUES
      (:canonical_id, :asset_class, :family, :instrument, :currency, :tenor,
       :field, :frequency, :units, :description)
    ON CONFLICT (canonical_id) DO NOTHING
    RETURNING canonical_id, asset_class, family, instrument, currency, tenor,
      field, frequency, units, description, created_at, updated_at, deleted_at,
      deleted_by
"""

_SELECT_ONE_SQL: Final[str] = """
    SELECT canonical_id, asset_class, family, instrument, currency, tenor,
      field, frequency, units, description, created_at, updated_at, deleted_at,
      deleted_by
    FROM canonical_ids WHERE canonical_id = :canonical_id
"""

_SELECT_ALL_SQL: Final[str] = """
    SELECT canonical_id, asset_class, family, instrument, currency, tenor,
      field, frequency, units, description, created_at, updated_at, deleted_at,
      deleted_by
    FROM canonical_ids
    WHERE (:deleted = 'include')
       OR (:deleted = 'exclude' AND deleted_at IS NULL)
       OR (:deleted = 'only' AND deleted_at IS NOT NULL)
    ORDER BY canonical_id
"""

_SELECT_EXISTING_SQL: Final[str] = """
    SELECT canonical_id, units FROM canonical_ids
    WHERE canonical_id = ANY(:ids) AND deleted_at IS NULL
"""

_SOFT_DELETE_SQL: Final[str] = """
    UPDATE canonical_ids SET deleted_at = now(), deleted_by = :actor
    WHERE canonical_id = :canonical_id AND deleted_at IS NULL
    RETURNING canonical_id, asset_class, family, instrument, currency, tenor,
      field, frequency, units, description, created_at, updated_at, deleted_at,
      deleted_by
"""

_RESTORE_SQL: Final[str] = """
    UPDATE canonical_ids SET deleted_at = NULL, deleted_by = NULL
    WHERE canonical_id = :canonical_id AND deleted_at IS NOT NULL
    RETURNING canonical_id, asset_class, family, instrument, currency, tenor,
      field, frequency, units, description, created_at, updated_at, deleted_at,
      deleted_by
"""

_COUNT_POINTS_SQL: Final[str] = """
    SELECT count(*) AS n FROM quote_points WHERE canonical_id = :canonical_id
"""

# Version rows: the payload is the definition (no timestamps), so two versions
# differ only where the definition changed.
_INSERT_VERSION_SQL: Final[str] = """
    INSERT INTO series_versions
      (canonical_id, version_no, payload, change_type, change_reason, changed_by,
       request_id)
    SELECT :canonical_id,
           COALESCE((SELECT max(version_no) FROM series_versions
                     WHERE canonical_id = :canonical_id), 0) + 1,
           CAST(:payload AS jsonb), :change_type, :change_reason, :changed_by,
           :request_id
    RETURNING version_no
"""

_SELECT_VERSIONS_SQL: Final[str] = """
    SELECT canonical_id, version_no, payload, change_type, change_reason,
      changed_by, changed_at, request_id
    FROM series_versions WHERE canonical_id = :canonical_id
    ORDER BY version_no DESC
"""

_SELECT_VERSION_SQL: Final[str] = """
    SELECT canonical_id, version_no, payload, change_type, change_reason,
      changed_by, changed_at, request_id
    FROM series_versions WHERE canonical_id = :canonical_id AND version_no = :version_no
"""

DELETED_FILTERS: Final[tuple[str, ...]] = ("exclude", "include", "only")
VERSION_PAYLOAD_COLUMNS: Final[tuple[str, ...]] = ("canonical_id", *EDITABLE_COLUMNS)

# ``WITH ... RETURNING`` so a single round-trip yields the count of cascaded
# quote rows even though the canonical row is deleted separately below.
_DELETE_QUOTES_SQL: Final[str] = """
    WITH deleted AS (
        DELETE FROM quote_points WHERE canonical_id = :canonical_id RETURNING 1
    )
    SELECT count(*) AS deleted_quote_points FROM deleted
"""

_DELETE_SERIES_SQL: Final[str] = """
    DELETE FROM canonical_ids WHERE canonical_id = :canonical_id
    RETURNING canonical_id
"""


async def create_series(conn: AsyncConnection, fields: Mapping[str, Any]) -> dict[str, Any] | None:
    """Insert one ``md.canonical_ids`` row; return it, or ``None`` on conflict.

    ``fields`` must carry every insertable column (the caller derives the
    structural columns from the canonical-id grammar and applies defaults).
    ``ON CONFLICT DO NOTHING`` makes the uniqueness check atomic: a return of
    ``None`` means the ``canonical_id`` already exists (the caller maps that
    to a 409).
    """

    result = await conn.execute(text(_INSERT_SERIES_SQL), dict(fields))
    row = result.mappings().one_or_none()
    return dict(row) if row is not None else None


async def get_series(
    conn: AsyncConnection, canonical_id: str, *, include_deleted: bool = False
) -> dict[str, Any] | None:
    """Return one series row (all catalog columns), or ``None`` if missing.

    A soft-deleted series counts as missing unless ``include_deleted``.
    """

    result = await conn.execute(text(_SELECT_ONE_SQL), {"canonical_id": canonical_id})
    row = result.mappings().one_or_none()
    if row is None:
        return None
    if row["deleted_at"] is not None and not include_deleted:
        return None
    return dict(row)


async def list_series(conn: AsyncConnection, *, deleted: str = "exclude") -> list[dict[str, Any]]:
    """Return series rows ordered by ``canonical_id``.

    ``deleted`` is ``exclude`` (live series, the default), ``include`` (both)
    or ``only`` (soft-deleted series).
    """

    if deleted not in DELETED_FILTERS:
        msg = f"deleted must be one of {DELETED_FILTERS}"
        raise ValueError(msg)
    result = await conn.execute(text(_SELECT_ALL_SQL), {"deleted": deleted})
    return [dict(row) for row in result.mappings().all()]


async def series_units(conn: AsyncConnection, ids: Sequence[str]) -> dict[str, str]:
    """``canonical_id -> units`` for the live series among ``ids``."""

    if not ids:
        return {}
    result = await conn.execute(text(_SELECT_EXISTING_SQL), {"ids": list(ids)})
    return {row["canonical_id"]: row["units"] for row in result.mappings().all()}


async def soft_delete_series(
    conn: AsyncConnection, canonical_id: str, *, actor: str
) -> dict[str, Any] | None:
    """Mark a live series deleted (its values are kept); ``None`` if not live."""

    result = await conn.execute(
        text(_SOFT_DELETE_SQL), {"canonical_id": canonical_id, "actor": actor}
    )
    row = result.mappings().one_or_none()
    return dict(row) if row is not None else None


async def restore_series(conn: AsyncConnection, canonical_id: str) -> dict[str, Any] | None:
    """Clear the deletion mark of a series; ``None`` if it is not deleted."""

    result = await conn.execute(text(_RESTORE_SQL), {"canonical_id": canonical_id})
    row = result.mappings().one_or_none()
    return dict(row) if row is not None else None


async def count_points(conn: AsyncConnection, canonical_id: str) -> int:
    """Number of stored values of a series."""

    result = await conn.execute(text(_COUNT_POINTS_SQL), {"canonical_id": canonical_id})
    return int(result.mappings().one()["n"])


async def record_series_version(
    conn: AsyncConnection,
    row: Mapping[str, Any],
    *,
    change_type: str,
    changed_by: str,
    change_reason: str | None = None,
    request_id: str | None = None,
) -> int:
    """Append one ``md.series_versions`` row for ``row``; return its version number."""

    payload = {col: row.get(col) for col in VERSION_PAYLOAD_COLUMNS}
    result = await conn.execute(
        text(_INSERT_VERSION_SQL),
        {
            "canonical_id": row["canonical_id"],
            "payload": json.dumps(payload),
            "change_type": change_type,
            "change_reason": change_reason,
            "changed_by": changed_by,
            "request_id": request_id,
        },
    )
    return int(result.mappings().one()["version_no"])


async def list_series_versions(conn: AsyncConnection, canonical_id: str) -> list[dict[str, Any]]:
    """Every version row of a series, newest first."""

    result = await conn.execute(text(_SELECT_VERSIONS_SQL), {"canonical_id": canonical_id})
    return [dict(row) for row in result.mappings().all()]


async def get_series_version(
    conn: AsyncConnection, canonical_id: str, version_no: int
) -> dict[str, Any] | None:
    """One version row of a series, or ``None``."""

    result = await conn.execute(
        text(_SELECT_VERSION_SQL), {"canonical_id": canonical_id, "version_no": version_no}
    )
    row = result.mappings().one_or_none()
    return dict(row) if row is not None else None


async def existing_canonical_ids(conn: AsyncConnection, ids: Sequence[str]) -> set[str]:
    """Return the subset of ``ids`` that already exist in ``md.canonical_ids``.

    Used by the user-import path to REJECT (not auto-create) a value whose
    series has not been defined yet.
    """

    return set(await series_units(conn, ids))


async def update_series(
    conn: AsyncConnection, canonical_id: str, patch: Mapping[str, Any]
) -> dict[str, Any] | None:
    """Update the given metadata columns of a series; return the new row.

    ``patch`` keys MUST be a subset of :data:`EDITABLE_COLUMNS` (the caller
    validates this). Returns ``None`` when no such series exists (→ 404). An
    empty ``patch`` is treated as a no-op read-back so a caller that sent no
    editable field still gets the current row.
    """

    updates = {k: v for k, v in patch.items() if k in EDITABLE_COLUMNS}
    if not updates:
        return await get_series(conn, canonical_id)
    # ``set_clause`` interpolates only whitelisted (EDITABLE_COLUMNS) column
    # names — never a value — and ``_COLUMNS`` is a compile-time literal, so
    # no user input reaches the SQL grammar (values are bound parameters).
    set_clause = ", ".join(f"{col} = :{col}" for col in updates)
    sql = (
        f"UPDATE canonical_ids SET {set_clause} "  # noqa: S608
        f"WHERE canonical_id = :canonical_id AND deleted_at IS NULL RETURNING {_COLUMNS}"
    )
    params = {**updates, "canonical_id": canonical_id}
    result = await conn.execute(text(sql), params)
    row = result.mappings().one_or_none()
    return dict(row) if row is not None else None


async def delete_series(conn: AsyncConnection, canonical_id: str) -> int | None:
    """Delete a series AND its ``md.quote_points`` values for good.

    The API's default delete is :func:`soft_delete_series`; this is the
    ``purge`` path. Version rows are kept (they are the record that the
    series existed).

    Deletes the values first (so their count is captured — the FK
    ``ON DELETE CASCADE`` would otherwise remove them silently), then the
    canonical row. Returns the number of deleted quote points, or ``None`` if
    the series did not exist (→ 404; the caller's transaction rolls back so no
    partial delete is committed).
    """

    count_result = await conn.execute(text(_DELETE_QUOTES_SQL), {"canonical_id": canonical_id})
    deleted_quote_points = int(count_result.mappings().one()["deleted_quote_points"])
    series_result = await conn.execute(text(_DELETE_SERIES_SQL), {"canonical_id": canonical_id})
    if series_result.mappings().one_or_none() is None:
        return None
    return deleted_quote_points


__all__ = [
    "DELETED_FILTERS",
    "EDITABLE_COLUMNS",
    "count_points",
    "create_series",
    "delete_series",
    "existing_canonical_ids",
    "get_series",
    "get_series_version",
    "list_series",
    "list_series_versions",
    "record_series_version",
    "restore_series",
    "series_units",
    "soft_delete_series",
    "update_series",
]
