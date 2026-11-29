"""Quote-linked vol-surface grid cells: collect, validate, substitute.

A swaption vol surface carries its numbers in grids: the ATM matrix ``vols``,
the SABR-params ``alpha`` / ``beta`` / ``rho`` / ``nu``, the smile-cube /
SABR-calibrate ``vols`` tensor and the smile-cube ``atm_forwards``. Each grid
is the engine shape ``{n_rows, n_cols, values, quote_ids?}`` or
``{n_1, n_2, n_3, values, quote_ids?}``: ``quote_ids`` is parallel to
``values`` and a non-empty entry links that cell to a market-data series.

Linked cells are resolved SERVER-SIDE from market data at the request's
as-of (the engine never sees a quote id, the client never
supplies the number). This module is the pure part of that: it walks a
surface payload, reports every linked cell with its coordinates (so a missing
quote names the cell) and every cell with neither a number nor a quote id
(never sent as 0), and writes resolved values back into a copy of the payload
with ``quote_ids`` removed.
"""

from __future__ import annotations

import copy
import math
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any


@dataclass(frozen=True, slots=True)
class VolCellRef:
    """One grid cell linked to a market-data quote."""

    quote_id: str
    vol_surface: str
    field: str
    cell: tuple[int, ...]

    def as_detail(self) -> dict[str, Any]:
        return {
            "quote_id": self.quote_id,
            "vol_surface": self.vol_surface,
            "field": self.field,
            "cell": list(self.cell),
        }


@dataclass(frozen=True, slots=True)
class VolCellProblem:
    """A grid cell (or grid) that cannot be sent to the engine."""

    vol_surface: str
    field: str
    cell: tuple[int, ...] | None
    reason: str

    def as_detail(self) -> dict[str, Any]:
        out: dict[str, Any] = {
            "vol_surface": self.vol_surface,
            "field": self.field,
            "reason": self.reason,
        }
        if self.cell is not None:
            out["cell"] = list(self.cell)
        return out


def _inner(payload: Mapping[str, Any]) -> Mapping[str, Any]:
    """The concrete spec: ``payload.payload`` (nested envelope) or ``payload`` (flat)."""

    inner = payload.get("payload")
    return inner if isinstance(inner, Mapping) else payload


def _int(value: object) -> int | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return int(value)


def _is_number(value: object) -> bool:
    return (
        not isinstance(value, bool)
        and isinstance(value, (int, float))
        and math.isfinite(float(value))
    )


def _grids(inner: Mapping[str, Any]) -> list[tuple[str, Mapping[str, Any]]]:
    return [
        (str(key), value)
        for key, value in inner.items()
        if key != "base" and isinstance(value, Mapping) and isinstance(value.get("values"), list)
    ]


def _cell(grid: Mapping[str, Any], flat: int) -> tuple[int, ...]:
    """Row-major coordinates of ``flat`` (``(row, col)`` / ``(i, j, k)``)."""

    n2, n3 = _int(grid.get("n_2")), _int(grid.get("n_3"))
    if n2 and n3:
        return (flat // (n2 * n3), (flat // n3) % n2, flat % n3)
    n_cols = _int(grid.get("n_cols"))
    if n_cols:
        return (flat // n_cols, flat % n_cols)
    return (flat,)


def _quote_id_at(quote_ids: list[Any], flat: int) -> str | None:
    if flat >= len(quote_ids):
        return None
    qid = quote_ids[flat]
    return qid if isinstance(qid, str) and qid.strip() else None


def scan_vol_surface_cells(
    vol_surface: str, payload: Mapping[str, Any]
) -> tuple[list[VolCellRef], list[VolCellProblem]]:
    """Collect the quote-linked cells and the unusable cells of one surface payload."""

    refs: list[VolCellRef] = []
    problems: list[VolCellProblem] = []
    for field, grid in _grids(_inner(payload)):
        values: list[Any] = list(grid.get("values") or [])
        raw_ids = grid.get("quote_ids", grid.get("quoteIds"))
        quote_ids: list[Any] = list(raw_ids) if isinstance(raw_ids, list) else []
        if quote_ids and len(quote_ids) != len(values):
            problems.append(
                VolCellProblem(
                    vol_surface=vol_surface,
                    field=field,
                    cell=None,
                    reason=(
                        f"quote_ids has {len(quote_ids)} entries but values has "
                        f"{len(values)}; they must be parallel (use '' for an inline cell)."
                    ),
                )
            )
            continue
        for flat, value in enumerate(values):
            qid = _quote_id_at(quote_ids, flat)
            if qid is not None:
                refs.append(
                    VolCellRef(
                        quote_id=qid, vol_surface=vol_surface, field=field, cell=_cell(grid, flat)
                    )
                )
            elif not _is_number(value):
                problems.append(
                    VolCellProblem(
                        vol_surface=vol_surface,
                        field=field,
                        cell=_cell(grid, flat),
                        reason="cell has neither a numeric value nor a quote id",
                    )
                )
    return refs, problems


def substitute_vol_surface_cells(
    payload: Mapping[str, Any], quote_values: Mapping[str, float]
) -> dict[str, Any]:
    """Return a copy of ``payload`` with linked cells resolved and ``quote_ids`` dropped.

    Every linked cell's quote id must be in ``quote_values`` (the caller has
    already turned misses into a 422). Grids without links are left untouched
    apart from dropping an all-empty ``quote_ids``.
    """

    out: dict[str, Any] = copy.deepcopy(dict(payload))
    inner_raw = out.get("payload")
    inner: dict[str, Any] = inner_raw if isinstance(inner_raw, dict) else out
    for field, grid in _grids(inner):
        grid_out = dict(grid)
        raw_ids = grid_out.pop("quote_ids", None)
        alt_ids = grid_out.pop("quoteIds", None)
        ids = raw_ids if isinstance(raw_ids, list) else alt_ids
        if isinstance(ids, list):
            values = list(grid_out.get("values") or [])
            for flat in range(len(values)):
                qid = _quote_id_at(ids, flat)
                if qid is not None:
                    values[flat] = float(quote_values[qid])
            grid_out["values"] = values
        inner[field] = grid_out
    return out


__all__ = [
    "VolCellProblem",
    "VolCellRef",
    "scan_vol_surface_cells",
    "substitute_vol_surface_cells",
]
