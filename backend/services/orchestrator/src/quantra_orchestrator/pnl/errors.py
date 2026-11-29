"""Typed errors of ``/v1/pnl-reports`` (rendered as ``{error, code, request_id, details}``)."""

from __future__ import annotations

from typing import Any

from fastapi import status

from quantra_orchestrator.portfolio.errors import _Coded


class PnlReportNotFoundError(_Coded):
    """404: no live report of the caller with that id."""

    code = "pnl_report_not_found"

    def __init__(self, report_id: str) -> None:
        super().__init__(
            status.HTTP_404_NOT_FOUND,
            f"P&L report {report_id} not found.",
            [{"entity": "pnl_report", "id": report_id}],
        )


class PnlRunNotUsableError(_Coded):
    """409: a run the report needs failed or was cancelled."""

    code = "pnl_run_not_usable"

    def __init__(self, run_id: str, run_status: str, *, field: str) -> None:
        super().__init__(
            status.HTTP_409_CONFLICT,
            f"Run {run_id} is {run_status}; a P&L report needs a queued, running or done "
            "valuation run (rerun it, or name another run).",
            [{"entity": "run", "id": run_id, "status": run_status, "field": field}],
        )


class PnlRunMismatchError(_Coded):
    """422: the two runs cannot be compared (other book, not a valuation, same run, order)."""

    code = "pnl_runs_not_comparable"

    def __init__(self, message: str, details: list[dict[str, Any]]) -> None:
        super().__init__(status.HTTP_422_UNPROCESSABLE_CONTENT, message, details)


class PnlTooManyFactorsError(_Coded):
    """422: explain_by_factor with more changed market objects than the bound."""

    code = "pnl_too_many_factors"

    def __init__(self, count: int, limit: int) -> None:
        super().__init__(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            f"{count} market objects changed between the two snapshots; the factor split "
            f"reprices the trades once per object and is limited to {limit}. Ask for the "
            "report without explain_by_factor.",
            [{"field": "explain_by_factor", "changed_objects": count, "limit": limit}],
        )


__all__ = [
    "PnlReportNotFoundError",
    "PnlRunMismatchError",
    "PnlRunNotUsableError",
    "PnlTooManyFactorsError",
]
