"""Request / response models of ``/v1/pnl-reports`` (portfolio P3)."""

from __future__ import annotations

from datetime import date, datetime
from typing import Any, Literal, Self
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, model_validator

from quantra_orchestrator.data.schemas import CountedPageMeta, PageMeta
from quantra_orchestrator.runs.causes import with_cause

ReportStatus = Literal["queued", "running", "done", "failed"]
ReportStage = Literal["runs", "roll", "report", "finished"]
LineCategory = Literal["common", "new", "removed", "amended"]
LineStatus = Literal["ok", "residual", "excluded"]

MAX_FACTORS = 20


class PnlReportCreate(BaseModel):
    """Two runs of the book, or two snapshots (the runs are found or queued)."""

    model_config = ConfigDict(extra="forbid")

    book_id: UUID
    run_a_id: UUID | None = Field(default=None, description="The older valuation run (A).")
    run_b_id: UUID | None = Field(default=None, description="The newer valuation run (B).")
    snapshot_a_id: UUID | None = Field(
        default=None,
        description=(
            "Instead of run_a_id: a frozen market snapshot; the book's valuation run on it "
            "is reused (queued, running or done), else queued."
        ),
    )
    snapshot_b_id: UUID | None = Field(default=None, description="Instead of run_b_id.")
    allow_partial: bool = Field(
        default=False,
        description=(
            "Snapshots mode: queue the runs even when a snapshot does not hold every market "
            "object the book reads (those trades are refused in that run and listed as "
            "excluded); default: 422 snapshot_incomplete."
        ),
    )
    explain_by_factor: bool = Field(
        default=False,
        description=(
            f"Split the market move by changed market object (at most {MAX_FACTORS}): one "
            "more pass of the common trades per object."
        ),
    )

    @model_validator(mode="after")
    def _one_pair(self) -> PnlReportCreate:
        runs = self.run_a_id is not None or self.run_b_id is not None
        snaps = self.snapshot_a_id is not None or self.snapshot_b_id is not None
        if runs and snaps:
            msg = "name either run_a_id and run_b_id, or snapshot_a_id and snapshot_b_id"
            raise ValueError(msg)
        if runs and (self.run_a_id is None or self.run_b_id is None):
            msg = "run_a_id and run_b_id go together"
            raise ValueError(msg)
        if snaps and (self.snapshot_a_id is None or self.snapshot_b_id is None):
            msg = "snapshot_a_id and snapshot_b_id go together"
            raise ValueError(msg)
        if not runs and not snaps:
            msg = "name run_a_id and run_b_id, or snapshot_a_id and snapshot_b_id"
            raise ValueError(msg)
        return self


class PnlProgress(BaseModel):
    model_config = ConfigDict(extra="allow")

    stage: ReportStage = "runs"
    runs: dict[str, Any] = Field(
        default_factory=dict, description="Status and progress of runs A and B."
    )
    roll: dict[str, Any] | None = Field(
        default=None,
        description=(
            "Progress of the passes the report queues once A and B are done: the roll, "
            "the cash pass and the factor passes (``total`` / ``done`` summed over all "
            "of them, ``passes``)."
        ),
    )
    lines: int | None = None
    overall_total: int = Field(
        default=0,
        description=(
            "Every valuation the report needs: runs A and B, then the roll, cash and "
            "factor passes. Before A and B are done the passes are not known yet: they "
            "count as B's positions (``overall_estimated``)."
        ),
    )
    overall_done: int = Field(default=0, description="Valuations done of ``overall_total``.")
    overall_estimated: bool = Field(
        default=False,
        description="``overall_total`` still holds an estimate of the passes (stage ``runs``).",
    )

    @model_validator(mode="after")
    def _overall(self) -> Self:
        def counts(side: str) -> tuple[int, int, str | None]:
            found = self.runs.get(side) if isinstance(self.runs, dict) else None
            brief: dict[str, Any] = found if isinstance(found, dict) else {}
            raw = brief.get("progress")
            progress: dict[str, Any] = raw if isinstance(raw, dict) else {}
            total = int(progress.get("total") or 0)
            done = int(progress.get("done") or 0)
            status = brief.get("status")
            return total, (total if status == "done" else min(done, total)), status

        a_total, a_done, _ = counts("a")
        b_total, b_done, _ = counts("b")
        roll = self.roll if isinstance(self.roll, dict) else None
        if roll is not None and roll.get("total") is not None:
            roll_total = int(roll.get("total") or 0)
            roll_done = min(int(roll.get("done") or 0), roll_total)
            self.overall_estimated = False
        else:
            roll_total, roll_done = b_total, 0
            self.overall_estimated = self.stage == "runs"
        self.overall_total = a_total + b_total + roll_total
        done = a_done + b_done + roll_done
        if self.stage in ("report", "finished"):
            done = self.overall_total
        self.overall_done = min(done, self.overall_total)
        return self


class PnlReport(BaseModel):
    """A P&L report: the row, and once ``done`` its summary."""

    model_config = ConfigDict(extra="forbid")

    id: UUID
    book_id: UUID
    book_name: str | None = None
    run_a_id: UUID
    run_b_id: UUID
    snapshot_a_id: UUID
    snapshot_b_id: UUID
    as_of_a: date
    as_of_b: date
    explain_by_factor: bool
    status: ReportStatus
    progress: PnlProgress
    roll_run_id: UUID | None = Field(
        default=None, description="The pass of the common trades on snapshot A at B's date."
    )
    cash_run_id: UUID | None = Field(
        default=None,
        description=(
            "The pass of the common trades on snapshot A at A's date with their cash flows "
            "(the cash settled between the two dates)."
        ),
    )
    factor_runs: list[dict[str, Any]] = Field(
        default_factory=list, description="One pass per changed market object (factor split)."
    )
    reporting_currency: str | None = None
    fx_missing: bool | None = Field(
        default=None,
        description=(
            "Some trade currency has no FX rate to the reporting currency in snapshot B: the "
            "reporting totals are null, the per-currency totals are given."
        ),
    )
    fx_missing_currencies: list[str] | None = Field(
        default=None, description="The trade currencies without an FX rate in snapshot B."
    )
    totals: dict[str, Any] | None = None
    explain: dict[str, Any] | None = None
    waterfall: list[dict[str, Any]] | None = None
    counts: dict[str, Any] | None = None
    breakdowns: dict[str, Any] | None = None
    top_movers: list[dict[str, Any]] | None = None
    top_refused: list[dict[str, Any]] | None = None
    context: dict[str, Any] = Field(default_factory=dict)

    @model_validator(mode="after")
    def _causes(self) -> Self:
        for rows in (self.top_movers, self.top_refused):
            for row in rows or []:
                if isinstance(row, dict) and row.get("error"):
                    row["error"] = with_cause(row["error"])
        return self

    timing: dict[str, Any] = Field(default_factory=dict)
    error: dict[str, Any] | None = None
    created_by: str | None = None
    created_at: datetime
    updated_at: datetime


class PnlReportPage(BaseModel):
    model_config = ConfigDict(extra="forbid")

    items: list[PnlReport] = Field(default_factory=list)
    page: PageMeta


class PnlLine(BaseModel):
    """One trade of a report."""

    model_config = ConfigDict(extra="forbid")

    report_id: UUID
    seq: int
    category: LineCategory
    status: LineStatus
    position_a_id: UUID | None = None
    position_b_id: UUID | None = None
    book_id: UUID | None = None
    book_name: str | None = None
    product_kind: str
    trade_id: UUID
    priced_trade_id: UUID | None = None
    trade_name: str | None = None
    counterparty: str | None = None
    currency: str | None = None
    quantity_a: float | None = None
    quantity_b: float | None = None
    npv_a: float | None = Field(default=None, description="Run A: npv x quantity.")
    npv_b: float | None = Field(default=None, description="Run B: npv x quantity.")
    npv_roll: float | None = Field(
        default=None, description="The trade on snapshot A at B's date (common trades)."
    )
    pnl: float | None = None
    carry: float | None = None
    market: float | None = None
    residual: float | None = None
    cash: float | None = Field(
        default=None,
        description=(
            "Cash the trade settled in (A, B] (coupons received +, paid -), x quantity; "
            "common trades; null when the product reports no flows."
        ),
    )
    fx_rate: float | None = None
    fx_missing: bool = False
    pnl_reporting: float | None = None
    carry_reporting: float | None = None
    market_reporting: float | None = None
    residual_reporting: float | None = None
    cash_reporting: float | None = None
    factors: dict[str, Any] | None = None
    driver: str | None = None
    error: dict[str, Any] | None = Field(
        default=None,
        description="Why the line has no P&L: ``code``, ``message``, ``details``, ``cause``.",
    )
    pricing_history_a_id: UUID | None = None
    pricing_history_b_id: UUID | None = None

    @model_validator(mode="after")
    def _cause(self) -> Self:
        self.error = with_cause(self.error)
        return self


class LineTotals(BaseModel):
    ok: int = 0
    residual: int = 0
    excluded: int = 0


class PnlLinePage(BaseModel):
    model_config = ConfigDict(extra="forbid")

    items: list[PnlLine] = Field(default_factory=list)
    page: CountedPageMeta
    totals: LineTotals


__all__ = [
    "MAX_FACTORS",
    "LineCategory",
    "LineStatus",
    "LineTotals",
    "PnlLine",
    "PnlLinePage",
    "PnlProgress",
    "PnlReport",
    "PnlReportCreate",
    "PnlReportPage",
    "ReportStage",
    "ReportStatus",
]
