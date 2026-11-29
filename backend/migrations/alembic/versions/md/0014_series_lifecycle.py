"""market-data series: soft delete, restore and an append-only version history

``md.canonical_ids`` gains ``deleted_at`` / ``deleted_by``. Deleting a series
from the API now marks it deleted and keeps its values, so it can be
restored; a deleted series is hidden from lists, refuses imports and no
longer resolves for pricing.

``md.series_versions`` records one row per create / amend / delete /
restore of a series definition, with the full row after the change, the
actor, an optional reason and the request id. It is append-only for the
application role: ``md_rw`` has SELECT and INSERT, no UPDATE or DELETE.

Existing series get version 1 (``create``, actor ``system:migration``) so
every live series has a history from this revision on.

Revision ID: 0014_series_lifecycle
Revises: 0013_optional_roles_cleanup
Create Date: 2026-11-16
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0014_series_lifecycle"
down_revision: str | None = "0013_optional_roles_cleanup"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "canonical_ids",
        sa.Column("deleted_at", sa.TIMESTAMP(timezone=True), nullable=True),
        schema="md",
    )
    op.add_column("canonical_ids", sa.Column("deleted_by", sa.Text(), nullable=True), schema="md")

    op.create_table(
        "series_versions",
        sa.Column("id", sa.BigInteger(), sa.Identity(), primary_key=True),
        sa.Column("canonical_id", sa.Text(), nullable=False),
        sa.Column("version_no", sa.Integer(), nullable=False),
        sa.Column("payload", postgresql.JSONB(astext_type=sa.Text()), nullable=False),
        sa.Column("change_type", sa.Text(), nullable=False),
        sa.Column("change_reason", sa.Text(), nullable=True),
        sa.Column("changed_by", sa.Text(), nullable=False),
        sa.Column(
            "changed_at",
            sa.TIMESTAMP(timezone=True),
            nullable=False,
            server_default=sa.text("now()"),
        ),
        sa.Column("request_id", sa.Text(), nullable=True),
        sa.CheckConstraint(
            "change_type IN ('create', 'amend', 'delete', 'restore')",
            name="series_versions_change_type_valid",
        ),
        sa.CheckConstraint("version_no >= 1", name="series_versions_version_no_positive"),
        sa.CheckConstraint(
            "jsonb_typeof(payload) = 'object'", name="series_versions_payload_object"
        ),
        sa.UniqueConstraint(
            "canonical_id", "version_no", name="uq_series_versions_series_version"
        ),
        schema="md",
    )
    op.create_index(
        "ix_series_versions_canonical_id", "series_versions", ["canonical_id"], schema="md"
    )

    # The default privileges of md/0001 grant md_rw every DML right on new
    # tables; history is append-only for the application.
    op.execute("REVOKE UPDATE, DELETE, TRUNCATE ON md.series_versions FROM md_rw")
    op.execute("GRANT SELECT, INSERT ON md.series_versions TO md_rw")
    op.execute("GRANT SELECT ON md.series_versions TO md_ro")

    op.execute(
        """
        INSERT INTO md.series_versions
          (canonical_id, version_no, payload, change_type, changed_by, changed_at)
        SELECT c.canonical_id, 1,
               to_jsonb(c) - 'created_at' - 'updated_at' - 'deleted_at' - 'deleted_by',
               'create', 'system:migration', COALESCE(c.updated_at, now())
        FROM md.canonical_ids c
        """
    )


def downgrade() -> None:
    op.drop_index("ix_series_versions_canonical_id", table_name="series_versions", schema="md")
    op.drop_table("series_versions", schema="md")
    op.drop_column("canonical_ids", "deleted_by", schema="md")
    op.drop_column("canonical_ids", "deleted_at", schema="md")
