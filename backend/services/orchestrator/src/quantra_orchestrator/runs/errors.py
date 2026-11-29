"""Typed errors of ``/v1/runs`` (rendered as ``{error, code, request_id, details}``)."""

from __future__ import annotations

from typing import Any

from fastapi import status

from quantra_orchestrator.portfolio.errors import _Coded


class RunNotFoundError(_Coded):
    """404: no run of the caller with that id."""

    code = "run_not_found"

    def __init__(self, run_id: str) -> None:
        super().__init__(
            status.HTTP_404_NOT_FOUND,
            f"Run {run_id} not found.",
            [{"entity": "run", "id": run_id}],
        )


class RunNotCancellableError(_Coded):
    """409: the run already finished."""

    code = "run_not_cancellable"

    def __init__(self, run_id: str, run_status: str) -> None:
        super().__init__(
            status.HTTP_409_CONFLICT,
            f"Run {run_id} is {run_status}; only a queued or running run can be cancelled.",
            [{"entity": "run", "id": run_id, "status": run_status}],
        )


class RunNotFinishedError(_Coded):
    """409: :rerun-failed needs a finished run."""

    code = "run_not_finished"

    def __init__(self, run_id: str, run_status: str) -> None:
        super().__init__(
            status.HTTP_409_CONFLICT,
            f"Run {run_id} is {run_status}; wait until it finishes (or cancel it) to rerun.",
            [{"entity": "run", "id": run_id, "status": run_status}],
        )


class NothingToRerunError(_Coded):
    """409: the run has no refused or failed result."""

    code = "run_nothing_to_rerun"

    def __init__(self, run_id: str) -> None:
        super().__init__(
            status.HTTP_409_CONFLICT,
            f"Run {run_id} has no refused or failed trade to rerun.",
            [{"entity": "run", "id": run_id}],
        )


class RunKindNotRerunnableError(_Coded):
    """409: only a valuation run can be rerun (a P&L pass belongs to its report)."""

    code = "run_not_rerunnable"

    def __init__(self, run_id: str, kind: str) -> None:
        super().__init__(
            status.HTTP_409_CONFLICT,
            f"Run {run_id} is a {kind} pass of a P&L report; only a valuation run can be rerun.",
            [{"entity": "run", "id": run_id, "kind": kind}],
        )


class SnapshotIncompleteError(_Coded):
    """422: the snapshot does not pin market objects the book's trades read."""

    code = "snapshot_incomplete"

    def __init__(
        self,
        *,
        snapshot_id: str,
        snapshot_name: str,
        as_of: str,
        missing: list[dict[str, Any]],
        affected: int,
        positions: int,
    ) -> None:
        shown = ", ".join(f"{m['kind']} '{m['name']}'" for m in missing[:5])
        more = f" and {len(missing) - 5} more" if len(missing) > 5 else ""  # noqa: PLR2004
        hint = (
            f"Build a snapshot dated {as_of} that includes them "
            "(POST /v1/market-snapshots with scope all), or set config.allow_partial to "
            "value the book anyway (those trades are refused with snapshot_missing_item)."
        )
        super().__init__(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            f"Market snapshot '{snapshot_name}' does not hold {len(missing)} market "
            f"object(s) the book's trades read ({shown}{more}): {affected} of {positions} "
            f"positions could not be priced on it. {hint}",
            [
                {
                    "field": "market_snapshot_id",
                    "rule": "snapshot_incomplete",
                    "market_snapshot_id": snapshot_id,
                    "affected_positions": affected,
                    "positions": positions,
                    "missing_count": len(missing),
                    "hint": hint,
                },
                *missing,
            ],
        )


class NoFrozenSnapshotError(_Coded):
    """422: ``:value`` without a snapshot and the caller has no frozen one."""

    code = "market_snapshot_required"

    def __init__(self) -> None:
        super().__init__(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            "You have no frozen market snapshot; build one (POST /v1/market-snapshots) "
            "or pass market_snapshot_id.",
            [{"field": "market_snapshot_id"}],
        )


class SensitivityTooManyScenariosError(_Coded):
    """422: the bump would make more scenarios than the setting allows."""

    code = "sensitivity_too_many_scenarios"

    def __init__(self, count: int, limit: int, curves: int) -> None:
        super().__init__(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            f"The run would make {count} scenarios over {curves} curve(s); the limit is "
            f"{limit} (SENSITIVITY_MAX_SCENARIOS). Pass sensitivity.curve_ids, or use "
            "mode parallel.",
            [
                {
                    "field": "sensitivity",
                    "rule": "max_scenarios",
                    "scenarios": count,
                    "limit": limit,
                    "curves": curves,
                }
            ],
        )


class SensitivityInvalidError(_Coded):
    """422: a sensitivity request the run cannot honour (bump 0, no curve, ...)."""

    code = "sensitivity_invalid"

    def __init__(self, message: str, field: str) -> None:
        super().__init__(status.HTTP_422_UNPROCESSABLE_CONTENT, message, [{"field": field}])


class RunNotSensitivityError(_Coded):
    """409: sensitivities asked of a run of another kind."""

    code = "run_not_sensitivity"

    def __init__(self, run_id: str, kind: str) -> None:
        super().__init__(
            status.HTTP_409_CONFLICT,
            f"Run {run_id} is a {kind} run; sensitivities exist only for kind sensitivity.",
            [{"entity": "run", "id": run_id, "kind": kind}],
        )


class NotImplementedYetError(_Coded):
    """501: a route of the contract whose implementation has not landed yet."""

    code = "not_implemented"

    def __init__(self, what: str) -> None:
        super().__init__(status.HTTP_501_NOT_IMPLEMENTED, f"{what} is not implemented yet.")


__all__ = [
    "NoFrozenSnapshotError",
    "NotImplementedYetError",
    "NothingToRerunError",
    "RunKindNotRerunnableError",
    "RunNotCancellableError",
    "RunNotFinishedError",
    "RunNotFoundError",
    "RunNotSensitivityError",
    "SensitivityInvalidError",
    "SensitivityTooManyScenariosError",
    "SnapshotIncompleteError",
]
