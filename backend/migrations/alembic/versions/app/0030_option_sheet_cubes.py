"""option_sheets: swaption quote cubes (kind ``swaption_cube``)

A swaption quote cube (expiries x tenors x strikes as spreads from the ATM
forward, a vol per node; ATM only = one strike 0) is saved as an option sheet
of kind ``swaption_cube`` so swaption quotes get the same entity, provenance,
history and delete / restore as equity option sheets. The stored ``sheet`` is
``{as_of_date, cube}``; the summary columns are computed from the cube
(``underlying_id`` = the swap index id, ``lines`` = quoted nodes,
``expiries``, ``strike_min`` / ``strike_max`` = the strike axis). A cube has
no spot: ``spot`` becomes nullable, NULL exactly for ``swaption_cube`` rows.

Revision ID: 0030_option_sheet_cubes
Revises: 0029_snapshot_fixings
Create Date: 2026-11-21
"""

from __future__ import annotations

from collections.abc import Sequence

from alembic import op

revision: str = "0030_option_sheet_cubes"
down_revision: str | None = "0029_snapshot_fixings"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_TABLE = "option_sheets"
_OLD_KINDS = ("synthetic", "published", "uploaded", "pasted", "edited", "licensed_copy")
_NEW_KINDS = (*_OLD_KINDS, "swaption_cube")


def _kinds_check(kinds: Sequence[str]) -> str:
    return "kind IN (" + ", ".join(f"'{k}'" for k in kinds) + ")"


def upgrade() -> None:
    op.drop_constraint("option_sheets_kind_valid", _TABLE, schema="app", type_="check")
    op.create_check_constraint(
        "option_sheets_kind_valid", _TABLE, _kinds_check(_NEW_KINDS), schema="app"
    )
    op.drop_constraint("option_sheets_spot_positive", _TABLE, schema="app", type_="check")
    op.alter_column(_TABLE, "spot", nullable=True, schema="app")
    op.create_check_constraint(
        "option_sheets_spot_positive",
        _TABLE,
        "(kind = 'swaption_cube' AND spot IS NULL)"
        " OR (kind <> 'swaption_cube' AND spot IS NOT NULL AND spot > 0)",
        schema="app",
    )


def downgrade() -> None:
    op.execute("DELETE FROM app.option_sheets WHERE kind = 'swaption_cube'")
    op.drop_constraint("option_sheets_spot_positive", _TABLE, schema="app", type_="check")
    op.alter_column(_TABLE, "spot", nullable=False, schema="app")
    op.create_check_constraint("option_sheets_spot_positive", _TABLE, "spot > 0", schema="app")
    op.drop_constraint("option_sheets_kind_valid", _TABLE, schema="app", type_="check")
    op.create_check_constraint(
        "option_sheets_kind_valid", _TABLE, _kinds_check(_OLD_KINDS), schema="app"
    )
