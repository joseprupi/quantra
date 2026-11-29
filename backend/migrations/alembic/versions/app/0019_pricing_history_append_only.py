"""pricing history append-only at the database level

``app.pricing_history`` is documented and exposed as an append-only audit
log (no update or delete route), but the application role kept the
UPDATE/DELETE privileges it inherits from the schema default privileges.
This revision revokes them, as ``0013_entity_versions`` does for the entity
audit trail: ``app_rw`` keeps SELECT + INSERT. Retention (deleting old
rows) is an administrative task run with the admin role.

Revision ID: 0019_pricing_history_append_only
Revises: 0018_option_sheet_curve_refs
Create Date: 2026-11-16
"""

from __future__ import annotations

from collections.abc import Sequence

from alembic import op

revision: str = "0019_pricing_history_append_only"
down_revision: str | None = "0018_option_sheet_curve_refs"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.execute("REVOKE UPDATE, DELETE, TRUNCATE ON TABLE app.pricing_history FROM app_rw")


def downgrade() -> None:
    op.execute("GRANT UPDATE, DELETE ON TABLE app.pricing_history TO app_rw")
