"""managed_entities: entities the nightly date roll may rewrite

The ``roll-curve-dates`` job keeps two kinds of seeded entities on the
latest market-data date: the market-data-backed reference curves and the
optional example set. It used to select them by keys inside their JSON
columns (``body.local_id``, a ``seed_example`` object), which any API client
can write: a copy of a seeded curve (import, backup restore, "save as") was
rewritten every night too.

This table is the server-side marker. Its rows are written only by the roll
job (which registers an entity whose creation or adoption was recorded in
``app.entity_versions`` with the seed's change reason) and by this
revision's one-time backfill; no API route reads or writes it.

* ``role``: ``md_curve:<target>`` for a market-data-backed curve (the target
  names the series family it follows) or ``example`` for the example set.
* Backfill: the rows that carry the JSON markers today (existing installs),
  owner-scoped as they are.

Revision ID: 0020_managed_entities
Revises: 0019_pricing_history_append_only
Create Date: 2026-11-16
"""

from __future__ import annotations

from collections.abc import Sequence

from alembic import op

revision: str = "0020_managed_entities"
down_revision: str | None = "0019_pricing_history_append_only"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

# Frozen copy of the marker layout at this revision (migrations do not import
# application code): table -> JSONB column holding the ``seed_example`` marker.
_EXAMPLE_MARKER_COLUMNS: tuple[tuple[str, str], ...] = (
    ("curves", "body"),
    ("curve_sets", "body"),
    ("credit_curves", "body"),
    ("indices", "body"),
    ("vol_surfaces", "payload"),
    ("swaption_models", "payload"),
    ("swaps_ir", "request"),
    ("swaps_inflation", "request"),
    ("swaptions", "request"),
    ("bonds_fixed", "request"),
    ("bonds_floating", "request"),
    ("cds", "request"),
    ("equity_options", "request"),
    ("fx_forwards", "request"),
)
_MD_CURVE_TARGETS: tuple[str, ...] = ("md-gbp-boe-ois", "md-usd-treasury")


def upgrade() -> None:
    op.execute(
        """
        CREATE TABLE app.managed_entities (
          entity_type   text        NOT NULL,
          entity_id     uuid        NOT NULL,
          owner_uid     text        NOT NULL,
          role          text        NOT NULL CHECK (length(trim(role)) > 0),
          registered_at timestamptz NOT NULL DEFAULT now(),
          PRIMARY KEY (entity_type, entity_id)
        )
        """
    )
    op.execute("CREATE INDEX ix_managed_entities_owner_role ON app.managed_entities (owner_uid, role)")
    op.execute(
        "COMMENT ON TABLE app.managed_entities IS 'Entities the roll-curve-dates job keeps "
        "on the latest market-data date. Written by that job only; no API route.'"
    )
    op.execute("REVOKE ALL ON TABLE app.managed_entities FROM app_rw, app_ro")
    op.execute("GRANT SELECT, INSERT, DELETE ON TABLE app.managed_entities TO app_rw")
    op.execute("GRANT SELECT ON TABLE app.managed_entities TO app_ro")

    targets = ", ".join(f"'{t}'" for t in _MD_CURVE_TARGETS)
    op.execute(
        f"""
        INSERT INTO app.managed_entities (entity_type, entity_id, owner_uid, role)
        SELECT 'curves', c.id, c.owner_uid, 'md_curve:' || (c.body->>'local_id')
        FROM app.curves AS c
        WHERE c.deleted_at IS NULL AND c.body->>'local_id' IN ({targets})
        ON CONFLICT DO NOTHING
        """  # noqa: S608 -- literals from the fixed tuple above
    )
    for table, column in _EXAMPLE_MARKER_COLUMNS:
        op.execute(
            f"""
            INSERT INTO app.managed_entities (entity_type, entity_id, owner_uid, role)
            SELECT '{table}', t.id, t.owner_uid, 'example'
            FROM app.{table} AS t
            WHERE t.deleted_at IS NULL AND (t.{column} -> 'seed_example') IS NOT NULL
            ON CONFLICT DO NOTHING
            """  # noqa: S608 -- identifiers from the fixed tuple above
        )


def downgrade() -> None:
    op.execute("DROP TABLE IF EXISTS app.managed_entities")
