"""Roll the real MD-backed demo curves' ``reference_date`` forward.

After a real-vendor ingest tick (``boe_ois`` / ``treasury``), the freshest
business day present in ``md.quote_points`` advances (the BoE "latest" OIS
workbook lands yesterday's fixing). The seeded "always current" demo curves
must track it: their ``app.curves.reference_date`` is bumped to the latest
``as_of`` of the series they reference, so a fresh price on the
auto-defaulted As-Of resolves those quotes at an exact-match date
(the resolver keys on the latest quote with ``as_of <= as_of``).

Read/write split (pool isolation):

* the latest date is READ from ``md.quote_points`` via the ``md_rw`` engine
  (the ingester already owns it — no new DSN needed for the read);
* the bump is WRITTEN to ``app.curves`` via a dedicated ``app_rw`` engine
  (``POSTGRES_DSN_APP_RW`` — the one extra DSN the roll job carries).

Safety properties:

* **registered entities only** — the job rewrites only entities listed in
  ``app.managed_entities`` (a table no API route writes). An entity is
  registered once, by this job, when its creation (or adoption) was recorded
  in ``app.entity_versions`` with the seed scripts' change reason
  (:data:`SEED_CHANGE_REASON` / :data:`ADOPT_CHANGE_REASON`) and it carries
  the matching JSON marker. A copy of a seeded entity (import, backup
  restore, "save as") is never registered, so never rolled;
* **audited** — every rewrite appends an ``app.entity_versions`` row
  (``change_type='amend'``, actor :data:`ROLL_ACTOR`, reason
  ``"rolled to <date>"``) in the same transaction as the row update;
* **owner-scoped** — bounded to a single ``owner_uid`` (the bundle's implicit
  ``dev-user``);
* **complete dates only** — a curve rolls to the latest date on which every
  series of its family that published in the last month has a value, so a
  partly published day is never chosen;
* **idempotent** — an entity already at the target date is not touched (no
  version row either).

All SQL is unqualified and relies on the pinned per-role ``search_path``
exactly like :mod:`quantra_md_ingester.writer` / :mod:`quantra_md_ingester.series`.
"""

from __future__ import annotations

import json
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import date
from typing import Any, Final

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine

from quantra_common.db import make_app_engine
from quantra_common.demo_examples import (
    EXTRA_JSON_COLUMNS,
    MARKER_COLUMNS,
    REFERENCE_DATE_TABLES,
    SEED_MARKER_KEY,
    read_marker,
    roll_entity_json,
    roll_json,
)
from quantra_common.logging import get_logger
from quantra_common.settings.base import Settings

logger = get_logger(__name__)

# The bundle's implicit single user (dev-auth bypass); the seed script
# creates every demo entity under this uid.
DEFAULT_ROLL_OWNER_UID: Final[str] = "dev-user"

#: ``X-Change-Reason`` the seed scripts send when they create a market-data
#: curve or an example entity (``scripts/seed_reference_entities.py``).
SEED_CHANGE_REASON: Final[str] = "seeded reference data (rolled daily)"
#: ``X-Change-Reason`` of ``seed_reference_entities.py --adopt``.
ADOPT_CHANGE_REASON: Final[str] = "adopted as a rolling demo example"
#: ``changed_by_uid`` of the version rows this job appends.
ROLL_ACTOR: Final[str] = "system:roll-curve-dates"
#: ``app.managed_entities.role`` of the example set.
EXAMPLE_ROLE: Final[str] = "example"


@dataclass(frozen=True, slots=True)
class RollTarget:
    """One real MD-backed curve to keep current.

    ``curve_local_id`` is the seed's ``body.local_id`` for that curve; it is
    only used to register the seeded curve (role ``md_curve:<local_id>`` in
    ``app.managed_entities``). ``series_prefix`` selects the
    ``md.quote_points`` rows whose latest complete date defines "today's"
    curve date (a ``canonical_id LIKE 'prefix%'`` match).
    """

    label: str
    curve_local_id: str
    series_prefix: str

    @property
    def role(self) -> str:
        """``app.managed_entities.role`` of this target's curve."""

        return f"md_curve:{self.curve_local_id}"


# The market-data-backed curves the seed script plants
# (``scripts/seed_reference_entities.py``): the GBP SONIA OIS curve on the
# BoE par strip and the USD Treasury curve on the Treasury par yields.
DEFAULT_ROLL_TARGETS: Final[tuple[RollTarget, ...]] = (
    RollTarget(
        label="GBP SONIA OIS (BoE)",
        curve_local_id="md-gbp-boe-ois",
        series_prefix="GBP.RATES.BOE.OIS.",
    ),
    RollTarget(
        label="USD Treasury (UST official)",
        curve_local_id="md-usd-treasury",
        series_prefix="USD.RATES.UST.OFFICIAL.",
    ),
)


@dataclass(slots=True)
class RollResult:
    """Per-target outcome of a roll."""

    label: str
    curve_local_id: str
    series_prefix: str
    latest_date: date | None
    curves_updated: int

    def as_dict(self) -> dict[str, object]:
        return {
            "label": self.label,
            "curve_local_id": self.curve_local_id,
            "series_prefix": self.series_prefix,
            "latest_date": self.latest_date.isoformat() if self.latest_date else None,
            "curves_updated": self.curves_updated,
        }


# Latest COMPLETE business day for the target's series family: the most
# recent date on which every series of the family that published during the
# month before the family's last date has a value (never roll to a
# partly published day). Falls back to the plain latest date when no date is
# complete (for example a family that lost a series for good).
_LATEST_COMPLETE_DATE_SQL: Final[str] = """
    WITH fam AS (
      SELECT canonical_id, as_of::date AS d
      FROM quote_points
      WHERE canonical_id LIKE :prefix
    ), recent AS (
      SELECT * FROM fam WHERE d >= (SELECT max(d) FROM fam) - 31
    ), per_day AS (
      SELECT d, count(DISTINCT canonical_id) AS n FROM recent GROUP BY d
    )
    SELECT
      (SELECT max(d) FROM per_day
        WHERE n = (SELECT count(DISTINCT canonical_id) FROM recent)) AS complete_date,
      (SELECT max(d) FROM fam) AS latest_date
"""

# Registration of seeded entities (see the module docstring). The JSON marker
# must be present AND a version row must carry a seed/adopt change reason.
_REGISTER_SQL: Final[str] = """
    INSERT INTO managed_entities (entity_type, entity_id, owner_uid, role)
    SELECT :table, t.id, t.owner_uid, :role
    FROM {table} AS t
    WHERE t.owner_uid = :owner_uid
      AND t.deleted_at IS NULL
      AND {marker_sql}
      AND EXISTS (
        SELECT 1 FROM entity_versions AS v
        WHERE v.entity_type = :table AND v.entity_id = t.id
          AND v.change_reason IN (:seed_reason, :adopt_reason)
      )
    ON CONFLICT DO NOTHING
"""

_VERSION_INSERT_SQL: Final[str] = """
    INSERT INTO entity_versions (
      entity_type, entity_id, version_no, payload, change_type,
      change_reason, changed_by_uid, changed_by_email, request_id, owner_uid
    )
    SELECT :entity_type, CAST(:entity_id AS uuid), COALESCE(MAX(v.version_no), 0) + 1,
           CAST(:payload AS jsonb), 'amend', :reason, :actor, NULL, NULL, :owner_uid
    FROM entity_versions AS v
    WHERE v.entity_type = :entity_type AND v.entity_id = CAST(:entity_id AS uuid)
"""

# Registered + owner scoped, idempotent bump. RETURNING the post-update row
# (as the API's version snapshots: every column except ``owner_uid``).
_ROLL_CURVE_SQL: Final[str] = """
    UPDATE curves AS c
    SET reference_date = :ref_date
    FROM managed_entities AS m
    WHERE m.entity_type = 'curves' AND m.entity_id = c.id AND m.role = :role
      AND c.owner_uid = :owner_uid
      AND c.deleted_at IS NULL
      AND c.reference_date IS DISTINCT FROM :ref_date
    RETURNING c.id::text AS id, to_jsonb(c.*) - 'owner_uid' AS snapshot
"""


async def _latest_date_for_prefix(md_engine: AsyncEngine, prefix: str) -> date | None:
    async with md_engine.connect() as conn:
        result = await conn.execute(text(_LATEST_COMPLETE_DATE_SQL), {"prefix": f"{prefix}%"})
        row = result.mappings().one_or_none()
    if row is None:
        return None
    latest: date | None = row["complete_date"] or row["latest_date"]
    return latest


async def _register(
    conn: AsyncConnection,
    *,
    table: str,
    marker_sql: str,
    role: str,
    owner_uid: str,
    extra: dict[str, object] | None = None,
) -> int:
    """Register the seeded rows of ``table`` (see :data:`_REGISTER_SQL`)."""

    # ``table`` and ``marker_sql`` come from fixed maps in this module.
    sql = _REGISTER_SQL.format(table=table, marker_sql=marker_sql)
    result = await conn.execute(
        text(sql),
        {
            "table": table,
            "role": role,
            "owner_uid": owner_uid,
            "seed_reason": SEED_CHANGE_REASON,
            "adopt_reason": ADOPT_CHANGE_REASON,
            **(extra or {}),
        },
    )
    return int(result.rowcount or 0)


async def _append_version(
    conn: AsyncConnection,
    *,
    table: str,
    entity_id: str,
    snapshot: Any,  # noqa: ANN401 - JSONB value as returned by the driver
    owner_uid: str,
    target: date,
) -> None:
    payload = snapshot if isinstance(snapshot, str) else json.dumps(snapshot, default=str)
    await conn.execute(
        text(_VERSION_INSERT_SQL),
        {
            "entity_type": table,
            "entity_id": entity_id,
            "payload": payload,
            "reason": f"rolled to {target.isoformat()}",
            "actor": ROLL_ACTOR,
            "owner_uid": owner_uid,
        },
    )


async def _bump_curve(
    app_engine: AsyncEngine, *, owner_uid: str, target: RollTarget, ref_date: date
) -> int:
    async with app_engine.begin() as conn:
        await _register(
            conn,
            table="curves",
            marker_sql="t.body->>'local_id' = :local_id",
            role=target.role,
            owner_uid=owner_uid,
            extra={"local_id": target.curve_local_id},
        )
        result = await conn.execute(
            text(_ROLL_CURVE_SQL),
            {"ref_date": ref_date, "owner_uid": owner_uid, "role": target.role},
        )
        rows = result.mappings().all()
        for row in rows:
            await _append_version(
                conn,
                table="curves",
                entity_id=row["id"],
                snapshot=row["snapshot"],
                owner_uid=owner_uid,
                target=ref_date,
            )
        return len(rows)


async def roll_curve_dates(
    *,
    app_engine: AsyncEngine,
    md_engine: AsyncEngine,
    owner_uid: str = DEFAULT_ROLL_OWNER_UID,
    targets: Sequence[RollTarget] = DEFAULT_ROLL_TARGETS,
) -> list[RollResult]:
    """Bump each registered market-data curve's ``reference_date`` to its latest date.

    Returns one :class:`RollResult` per target. A target whose series has no
    ``md.quote_points`` yet (fresh volume, feed never ran) is reported with
    ``latest_date=None`` / ``curves_updated=0`` and left untouched — the
    seeded ``reference_date`` (or the last successful roll) persists.
    """

    results: list[RollResult] = []
    for target in targets:
        latest = await _latest_date_for_prefix(md_engine, target.series_prefix)
        updated = 0
        if latest is not None:
            updated = await _bump_curve(
                app_engine, owner_uid=owner_uid, target=target, ref_date=latest
            )
        logger.info(
            "md_ingester.roll_curve_dates.target",
            label=target.label,
            curve_local_id=target.curve_local_id,
            series_prefix=target.series_prefix,
            owner_uid=owner_uid,
            latest_date=latest.isoformat() if latest else None,
            curves_updated=updated,
        )
        results.append(
            RollResult(
                label=target.label,
                curve_local_id=target.curve_local_id,
                series_prefix=target.series_prefix,
                latest_date=latest,
                curves_updated=updated,
            )
        )
    return results


# --- Seeded demo examples (registered, inline rates) ---------------------
#
# The example entities ``seed_reference_entities.py --examples`` plants carry a
# ``seed_example`` marker (see ``quantra_common.demo_examples``) and are
# registered with role ``example``. They roll to
# the date the portal defaults its As-Of to: the latest BoE SONIA OIS date
# (``GBP.RATES.BOE.OIS.``) when the Bank of England feeds are on, else the
# latest US Treasury date (``USD.RATES.UST.OFFICIAL.``, loaded by default),
# falling back to the latest date of any series.
EXAMPLE_DATE_PREFIXES: Final[tuple[str, ...]] = (
    "GBP.RATES.BOE.OIS.",
    "USD.RATES.UST.OFFICIAL.",
    "",
)


@dataclass(slots=True)
class ExampleRollResult:
    """Outcome of rolling the marked demo examples."""

    target_date: date | None
    updated: dict[str, int]

    def as_dict(self) -> dict[str, object]:
        return {
            "target_date": self.target_date.isoformat() if self.target_date else None,
            "updated": dict(self.updated),
            "total_updated": sum(self.updated.values()),
        }


async def latest_example_date(md_engine: AsyncEngine) -> date | None:
    """The date the examples roll to (first prefix with any data)."""

    for prefix in EXAMPLE_DATE_PREFIXES:
        latest = await _latest_date_for_prefix(md_engine, prefix)
        if latest is not None:
            return latest
    return None


async def _roll_example_table(
    app_engine: AsyncEngine, *, table: str, owner_uid: str, target: date
) -> int:
    marker_col = MARKER_COLUMNS[table]
    extra_cols = EXTRA_JSON_COLUMNS.get(table, ())
    cols = ", ".join(f"t.{c}" for c in (marker_col, *extra_cols))
    # Identifiers come from the fixed MARKER_COLUMNS map, never from input.
    select_sql = (
        f"SELECT t.id::text AS id, {cols} FROM {table} AS t "  # noqa: S608 # nosec B608
        "JOIN managed_entities AS m ON m.entity_type = :table AND m.entity_id = t.id "
        "AND m.role = :role "
        "WHERE t.owner_uid = :owner_uid AND t.deleted_at IS NULL FOR UPDATE OF t"
    )
    updated = 0
    async with app_engine.begin() as conn:
        await _register(
            conn,
            table=table,
            marker_sql=f"(t.{marker_col} -> '{SEED_MARKER_KEY}') IS NOT NULL",
            role=EXAMPLE_ROLE,
            owner_uid=owner_uid,
        )
        rows = (
            (
                await conn.execute(
                    text(select_sql),
                    {"owner_uid": owner_uid, "table": table, "role": EXAMPLE_ROLE},
                )
            )
            .mappings()
            .all()
        )
        for row in rows:
            container = row[marker_col]
            if not isinstance(container, dict):
                continue
            old_anchor = read_marker(container)
            rolled = roll_entity_json(container, target)
            if rolled is None or old_anchor is None:
                continue
            params: dict[str, object] = {"id": row["id"], "c0": json.dumps(rolled)}
            sets = [f"{marker_col} = CAST(:c0 AS jsonb)"]
            for i, extra in enumerate(extra_cols, start=1):
                value = row[extra]
                if value is None:
                    continue
                params[f"c{i}"] = json.dumps(roll_json(value, old_anchor, target))
                sets.append(f"{extra} = CAST(:c{i} AS jsonb)")
            if table in REFERENCE_DATE_TABLES:
                params["ref_date"] = target
                sets.append("reference_date = :ref_date")
            update_sql = (
                f"UPDATE {table} AS t SET {', '.join(sets)} "  # noqa: S608 # nosec B608
                "WHERE t.id = CAST(:id AS uuid) "
                "RETURNING to_jsonb(t.*) - 'owner_uid' AS snapshot"
            )
            snapshot = (await conn.execute(text(update_sql), params)).scalar_one()
            await _append_version(
                conn,
                table=table,
                entity_id=str(row["id"]),
                snapshot=snapshot,
                owner_uid=owner_uid,
                target=target,
            )
            updated += 1
    return updated


async def roll_seed_examples(
    *,
    app_engine: AsyncEngine,
    md_engine: AsyncEngine,
    owner_uid: str = DEFAULT_ROLL_OWNER_UID,
    target_date: date | None = None,
) -> ExampleRollResult:
    """Move every marked demo example to ``target_date`` (default: latest MD date).

    Marker- and owner-scoped; idempotent (an entity already anchored at the
    target is skipped). No market data ingested yet -> nothing moves.
    """

    target = target_date or await latest_example_date(md_engine)
    updated: dict[str, int] = {}
    if target is not None:
        for table in MARKER_COLUMNS:
            updated[table] = await _roll_example_table(
                app_engine, table=table, owner_uid=owner_uid, target=target
            )
    logger.info(
        "md_ingester.roll_seed_examples",
        owner_uid=owner_uid,
        target_date=target.isoformat() if target else None,
        updated=updated,
    )
    return ExampleRollResult(target_date=target, updated=updated)


def build_app_rw_engine(settings: Settings | None = None) -> AsyncEngine:
    """Return an ``app_rw`` async engine for the ``reference_date`` bump."""

    return make_app_engine("rw", settings=settings)


__all__ = [
    "ADOPT_CHANGE_REASON",
    "DEFAULT_ROLL_OWNER_UID",
    "DEFAULT_ROLL_TARGETS",
    "EXAMPLE_DATE_PREFIXES",
    "ROLL_ACTOR",
    "SEED_CHANGE_REASON",
    "ExampleRollResult",
    "RollResult",
    "RollTarget",
    "build_app_rw_engine",
    "latest_example_date",
    "roll_curve_dates",
    "roll_seed_examples",
]
