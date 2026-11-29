"""Find the live entities that reference another entity ("in use" check).

Entities reference each other inside their JSON columns: a curve set lists
curve ids, a saved trade names its curves, indices and surfaces, an option
sheet points at a discount and a dividend curve. There is no foreign key
for most of these links, so the check searches the caller's own live rows
for the referenced id (a UUID is distinctive enough to make a text search
reliable). Indices are also referenced by name (``"index_id": "SOFR"``), so
for an index the quoted name is searched too.

Used by ``GET /v1/{entity}/{id}/dependents`` and ``DELETE ...?if_unused=true``.
"""

from __future__ import annotations

from typing import Any

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncEngine

from quantra_orchestrator.data.repository import EntitySpec
from quantra_orchestrator.data.specs import NAMED_ENTITY_SPECS

_MAX_DEPENDENTS = 50


def _escape_like(value: str) -> str:
    return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


async def find_dependents(
    *,
    engine: AsyncEngine,
    owner_uid: str,
    spec: EntitySpec,
    row: dict[str, Any],
) -> list[dict[str, str]]:
    """Live rows of ``owner_uid`` (other than ``row``) that reference ``row``.

    Each item is ``{entity, id, name, match}`` where ``match`` is ``id`` or
    ``name``. At most 50 items are returned.
    """

    resource_id = str(row["id"])
    patterns = [f"%{_escape_like(resource_id)}%"]
    match_kinds = ["id"]
    if spec.table == "indices" and isinstance(row.get("name"), str) and row["name"]:
        patterns.append(f'%"{_escape_like(row["name"])}"%')
        match_kinds.append("name")

    match = "id" if match_kinds == ["id"] else "id_or_name"
    found: list[dict[str, str]] = []
    async with engine.connect() as conn:
        for other in NAMED_ENTITY_SPECS:
            clauses: list[str] = []
            binds: dict[str, Any] = {"owner_uid": owner_uid, "self_id": resource_id}
            for col in other.jsonb_columns:
                for index, pattern in enumerate(patterns):
                    key = f"p_{col}_{index}"
                    clauses.append(f"(t.{col}::text LIKE :{key} ESCAPE '\\')")
                    binds[key] = pattern
            for col in other.scalar_columns:
                if col.endswith("_id") and col != "quote_id":
                    clauses.append(f"(t.{col}::text = :ref_id)")
                    binds["ref_id"] = resource_id
            if not clauses:
                continue
            name_col = other.name_column or "id"
            sql = text(
                f"SELECT t.id::text AS id, t.{name_col}::text AS name "  # noqa: S608
                f"FROM app.{other.table} AS t "
                "WHERE t.owner_uid = :owner_uid AND t.deleted_at IS NULL "
                "AND t.id::text <> :self_id "
                f"AND ({' OR '.join(clauses)}) "
                f"LIMIT {_MAX_DEPENDENTS}"
            )
            rows = (await conn.execute(sql, binds)).mappings().all()
            for dep in rows:
                found.append(
                    {
                        "entity": other.entity,
                        "id": str(dep["id"]),
                        "name": str(dep["name"]),
                        "match": match,
                    }
                )
                if len(found) >= _MAX_DEPENDENTS:
                    return found
    return found


__all__ = ["find_dependents"]
