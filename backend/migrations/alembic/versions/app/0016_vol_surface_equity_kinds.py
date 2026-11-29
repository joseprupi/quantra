"""vol_surfaces.kind: + SviVolSpec, SsviVolSpec (equity vol from option quotes)

``/v1/calibrate-vol-surface`` returns equity surfaces in three engine payload
types: ``BlackVolSpec`` (the strike x expiry grid, already allowed),
``SviVolSpec`` (SVI slices) and ``SsviVolSpec`` (eSSVI slices). A saved
surface stores the engine payload as returned (+ ``provenance``) with
``kind`` = the engine ``payload_type``, so the CHECK list grows by the two
slice payloads. Nothing else changes; existing rows are untouched.

Revision ID: 0016_vol_surface_equity_kinds
Revises: 0015_fx_spots_and_fx_forwards
Create Date: 2026-11-07
"""

from __future__ import annotations

from collections.abc import Sequence

from alembic import op

revision: str = "0016_vol_surface_equity_kinds"
down_revision: str | None = "0015_fx_spots_and_fx_forwards"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_NAME = "vol_surfaces_kind_valid"
_KINDS_OLD = ("SwaptionVolSpec", "OptionletVolSpec", "BlackVolSpec")
_KINDS_NEW = (*_KINDS_OLD, "SviVolSpec", "SsviVolSpec")


def _check(kinds: tuple[str, ...]) -> str:
    return "kind IN (" + ", ".join(f"'{k}'" for k in kinds) + ")"


def upgrade() -> None:
    op.drop_constraint(_NAME, "vol_surfaces", schema="app", type_="check")
    op.create_check_constraint(_NAME, "vol_surfaces", _check(_KINDS_NEW), schema="app")


def downgrade() -> None:
    op.drop_constraint(_NAME, "vol_surfaces", schema="app", type_="check")
    op.create_check_constraint(_NAME, "vol_surfaces", _check(_KINDS_OLD), schema="app")
