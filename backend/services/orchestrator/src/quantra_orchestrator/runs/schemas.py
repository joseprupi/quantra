"""Request / response models of ``/v1/runs`` (portfolio P2, valuation runs)."""

from __future__ import annotations

from datetime import date, datetime
from typing import Any, Literal, Self
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, model_validator

from quantra_orchestrator.data.schemas import CountedPageMeta, PageMeta
from quantra_orchestrator.portfolio.kinds import ProductKind
from quantra_orchestrator.portfolio.schemas import SnapshotWarning

_Date = date  # a field named ``date`` below would shadow the type

MAX_CAUSES = 20
"""Distinct causes listed per error group of a run summary."""

RunStatus = Literal["queued", "running", "done", "failed", "cancelled"]
RunKind = Literal["valuation", "pnl_roll", "sensitivity", "block_build"]
SensitivityMode = Literal["per_quote", "parallel"]
SensitivityGroupBy = Literal["curve", "pillar", "trade", "sub_book", "product", "currency"]
ScenarioMethod = Literal["patched", "rebuilt", "refused", "unused"]
ResultStatus = Literal["priced", "refused", "failed", "timed_out"]

DEFAULT_BATCH_SIZE = 250
MAX_BATCH_SIZE = 5000
MAX_CONCURRENCY = 64


class RunConfig(BaseModel):
    """How a run prices the book. Every field is optional on input."""

    model_config = ConfigDict(extra="forbid")

    include_sub_books: bool = Field(
        default=True, description="Also value the positions of every book below this one."
    )
    batch_size: int = Field(
        default=DEFAULT_BATCH_SIZE,
        ge=1,
        le=MAX_BATCH_SIZE,
        description=(
            "Trades per engine request. Unset (the default): the runner plans requests "
            "from the engine's workers, at most 250 each (swaptions 50); given: "
            "requests of this size."
        ),
    )
    max_concurrency: int | None = Field(
        default=None,
        ge=1,
        le=MAX_CONCURRENCY,
        description="Engine requests in flight (default: the PRICING_MAX_CONCURRENCY setting).",
    )
    include_flows: bool = Field(
        default=False, description="Store each trade's cash flows on its result row."
    )
    products: list[ProductKind] | None = Field(
        default=None, description="Only these product kinds (default: all)."
    )
    adaptive_concurrency: bool = Field(
        default=True,
        description=(
            "Adjust the engine requests in flight from the engine's latency, starting at "
            "max_concurrency (up to the PRICING_MAX_CONCURRENCY_CEILING setting); false "
            "keeps max_concurrency fixed."
        ),
    )
    allow_partial: bool = Field(
        default=False,
        description=(
            "Queue the run even when the snapshot does not hold every market object the "
            "book's trades read (those trades are refused with snapshot_missing_item). "
            "Default: refused up front with 422 snapshot_incomplete."
        ),
    )


class SensitivityConfig(BaseModel):
    """What a ``sensitivity`` run bumps (``POST /v1/runs`` with ``kind: sensitivity``)."""

    model_config = ConfigDict(extra="forbid")

    bump_bp: float = Field(
        default=1.0,
        description=(
            "The bump added to each curve quote, in basis points (1.0 = +0.0001 on a rate "
            "quoted as a decimal). Not 0; |bump_bp| <= 1000."
        ),
    )
    mode: SensitivityMode = Field(
        default="per_quote",
        description=(
            "``per_quote``: one scenario per curve quote (pillar) of every curve the book's "
            "trades use; ``parallel``: one scenario per curve, every quote bumped together."
        ),
    )
    curve_ids: list[UUID] | None = Field(
        default=None,
        description="Only these curves (default: every curve the book's trades use).",
    )


class RunCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    kind: Literal["valuation", "sensitivity"] = Field(
        default="valuation",
        description=(
            "``valuation`` (default) or ``sensitivity`` (base valuation + one scenario per "
            "bumped curve quote; ``sensitivity`` holds the bump)."
        ),
    )
    book_id: UUID
    market_snapshot_id: UUID = Field(description="A frozen market snapshot; the run's as_of.")
    config: RunConfig | None = None
    sensitivity: SensitivityConfig | None = Field(
        default=None,
        description="Required shape of a ``sensitivity`` run (defaults when omitted).",
    )


class BookValueRequest(BaseModel):
    """``POST /v1/books/{id}:value``: a run on the latest frozen snapshot (or the one named)."""

    model_config = ConfigDict(extra="forbid")

    market_snapshot_id: UUID | None = Field(
        default=None, description="Default: the caller's latest frozen snapshot (by as_of)."
    )
    config: RunConfig | None = None


class RunProgress(BaseModel):
    """How far a run is. ``total`` / ``done`` count the positions valued once
    (the base valuation); a ``sensitivity`` run then values every position once
    per scenario (``scenario_total`` / ``scenario_done``). A progress bar reads
    ``overall_done`` of ``overall_total``: every pass of the run."""

    total: int = Field(default=0, description="Positions to value (the base valuation).")
    done: int = Field(default=0, description="Positions valued so far (any status).")
    priced: int = 0
    refused: int = 0
    failed: int = 0
    timed_out: int = Field(
        default=0, description="The engine request ran past the run's engine deadline."
    )
    scenarios: int = Field(
        default=0,
        description="A sensitivity run's scenarios that bump something (0 on other runs).",
    )
    scenario_total: int = Field(
        default=0, description="Scenario valuations to make: total x scenarios (sensitivity runs)."
    )
    scenario_done: int = Field(
        default=0,
        description=(
            "Scenario valuations made (or skipped: the position is refused at the base, or "
            "the scenario bumps no curve it reads)."
        ),
    )
    overall_total: int = Field(
        default=0, description="Every valuation of the run: total + scenario_total."
    )
    overall_done: int = Field(default=0, description="Every valuation done: done + scenario_done.")

    @model_validator(mode="after")
    def _overall(self) -> Self:
        self.overall_total = self.total + self.scenario_total
        self.overall_done = min(self.overall_total, self.done + self.scenario_done)
        return self


class ProductTiming(BaseModel):
    """How one product kind of a run was priced (summed over its tasks)."""

    model_config = ConfigDict(extra="allow")

    path: Literal["batch", "per_trade"] | None = Field(
        default=None,
        description="``batch`` (many trades per engine request) or ``per_trade`` (its route).",
    )
    trades: int = 0
    tasks: int = 0
    markets: int = Field(default=0, description="Distinct markets assembled (batch path).")
    batches: int = 0
    splits: int = Field(default=0, description="Refused batches split in halves.")
    engine_requests: int = 0
    task_wall_ms: float = 0.0
    preflight_refused: int = Field(
        default=0,
        description="Trades refused before pricing: their needed fixing is not published yet.",
    )
    preflight_probes: int = Field(
        default=0, description="Flagged trades priced alone to confirm the pre-flight."
    )
    preflight_overruled: int = Field(
        default=0, description="Flagged trades sent to the batches because a probe priced."
    )
    backpressure: int = Field(
        default=0,
        description=(
            "Engine requests refused because every worker was busy and sent again after a back-off."
        ),
    )
    groups: int = Field(
        default=0, description="Market groups priced (trades sharing one resolved market)."
    )
    chunking: str | None = Field(
        default=None,
        description=(
            "How groups became engine requests: ``affinity`` (default), ``split``, "
            "``balanced`` or ``fixed`` (an explicit batch_size, or no engine capacity)."
        ),
    )
    workers: int | None = Field(
        default=None, description="The engine workers the plan used (/meta capacity)."
    )
    cost_request_ms: float | None = Field(
        default=None, description="Engine ms per request the balanced plan assumed."
    )
    cost_trade_ms: float | None = Field(
        default=None, description="Engine ms per trade the balanced plan assumed."
    )
    requests: RequestSizes | None = None


class RequestSizes(BaseModel):
    """Sizes and engine latencies of a product's engine requests (one call each)."""

    model_config = ConfigDict(extra="allow")

    count: int = 0
    trades: int = 0
    min_trades: int | None = None
    max_trades: int | None = None
    engine_ms: float | None = None
    max_ms: float | None = None


class ConcurrencyAdjustment(BaseModel):
    model_config = ConfigDict(extra="allow")

    t_ms: float = Field(description="Milliseconds since the runner's limiter started.")
    limit: int
    ratio: float | None = Field(
        default=None, description="Window median latency / best median (null: an error)."
    )
    reason: str


class RunConcurrency(BaseModel):
    model_config = ConfigDict(extra="allow")

    adaptive: bool
    initial: int | None = None
    final: int | None = None
    max: int | None = None
    min: int | None = None
    ceiling: int | None = None
    adjustments: list[ConcurrencyAdjustment] = Field(default_factory=list)


class BlockTiming(BaseModel):
    """How a run used stored per-trade blocks (``RUN_TRADE_BLOCKS``; summed over its tasks)."""

    model_config = ConfigDict(extra="allow")

    mode: Literal["store", "off"] = "off"
    from_store: int = Field(default=0, description="Trades priced from a stored, current block.")
    built: int = Field(default=0, description="Blocks built in this run (missing or stale).")
    written: int = Field(default=0, description="Blocks written back to the table.")
    trades_loaded: int = Field(
        default=0, description="Trades whose saved body was read (no usable stored block)."
    )
    stale: int = Field(
        default=0,
        description=(
            "Stored blocks not used: the trade changed, or its market context differs "
            "(index conventions, a CDS's as_of)."
        ),
    )
    read_s: float = Field(default=0.0, description="Reading the stored blocks (summed).")
    assembly_s: float = Field(default=0.0, description="Assembling requests from blocks.")
    build_s: float = Field(default=0.0, description="Translating and packing new blocks.")
    write_s: float = Field(default=0.0, description="Writing blocks back (summed).")
    decode_s: float = Field(default=0.0, description="Decoding the engine responses (summed).")
    build_failed: int = Field(
        default=0,
        description="block_build runs: trades whose block could not be built (``failures``).",
    )
    write_errors: int = Field(
        default=0, description="Blocks whose write-back was abandoned (logged; built next run)."
    )
    fallback_trades: int = Field(
        default=0,
        description=(
            "Trades priced by the own path instead (a refused single trade or a translation "
            "error inside an assembled request)."
        ),
    )
    request_bytes_max: int | None = Field(default=None, description="Largest engine request.")
    request_bytes_total: int | None = Field(default=None, description="All engine requests.")
    response_bytes_total: int | None = Field(
        default=None, description="All engine responses of requests assembled from blocks."
    )
    failures: dict[str, dict[str, Any]] | None = Field(
        default=None,
        description=(
            "block_build runs: per product kind, per error code ``{count, message, trades}`` "
            "(trade ids, at most 5,000 per code)."
        ),
    )


class SensitivityTiming(BaseModel):
    """Where a sensitivity run spent its time (seconds, summed over scenarios)."""

    model_config = ConfigDict(extra="allow")

    ours_s: float = Field(default=0.0, description="Assembling / patching requests (ours).")
    engine_s: float = Field(default=0.0, description="Waiting on the engine (summed).")
    decode_s: float = Field(default=0.0, description="Decoding responses.")
    prep_s: float = Field(
        default=0.0,
        description="One-time preparation: markets, blocks, locating the quote slots.",
    )
    rebuild_s: float = Field(
        default=0.0, description="Scenarios whose market block was rebuilt (not patched)."
    )
    write_s: float = Field(default=0.0, description="Writing the deltas.")
    price_only: bool | None = Field(
        default=None,
        description=(
            "Scenario requests sent with the engine's ``price_only`` (NPVs only; "
            "``RUN_PRICE_ONLY``, engine >= 0.17.5). Absent on runs from before."
        ),
    )
    request_bytes: float | None = Field(
        default=None, description="Bytes of the scenario requests sent (summed)."
    )
    response_bytes: float | None = Field(
        default=None, description="Bytes of the scenario responses received (summed)."
    )


class RunTiming(BaseModel):
    model_config = ConfigDict(extra="allow")

    queued_at: datetime | None = None
    started_at: datetime | None = None
    finished_at: datetime | None = None
    requeued_at: datetime | None = None
    wall_ms: float | None = None
    trades_per_s: float | None = None
    engine_requests: int | None = None
    engine_ms: float | None = Field(
        default=None, description="Time spent waiting on engine calls (summed over requests)."
    )
    runners: list[str] | None = Field(default=None, description="The runners that priced it.")
    runner_max_rss_mb: float | None = Field(
        default=None, description="Peak resident memory of a runner process that priced it."
    )
    by_product: dict[str, ProductTiming] | None = None
    concurrency: RunConcurrency | None = Field(
        default=None,
        description="The engine requests in flight the runner chose over the run (adaptive).",
    )
    blocks: BlockTiming | None = Field(
        default=None, description="Stored per-trade blocks used by the run."
    )
    sensitivity: SensitivityTiming | None = Field(
        default=None, description="A sensitivity run's time split."
    )


class RunResponse(BaseModel):
    id: UUID
    kind: RunKind = Field(
        default="valuation",
        description=(
            "``valuation`` (a book on a snapshot), ``pnl_roll``: a pass a P&L report "
            "queued (its common trades on the older snapshot at the newer date, "
            "``pnl_report_id``), ``sensitivity`` (curve-quote bumps, ``sensitivity``) or "
            "``block_build`` (stored trade blocks of a book built, no result rows)."
        ),
    )
    book_id: UUID
    book_name: str | None = None
    market_snapshot_id: UUID
    market_snapshot_name: str | None = None
    as_of: date
    config: RunConfig
    status: RunStatus
    progress: RunProgress
    timing: RunTiming
    engine_version: str | None = None
    platform_version: str | None = None
    created_by: str | None = None
    manifest: dict[str, Any] = Field(default_factory=dict)
    error: dict[str, Any] | None = None
    source_run_id: UUID | None = Field(
        default=None, description="The run this one re-prices a subset of (:rerun-failed)."
    )
    cancel_requested: bool = False
    attempts: int = 0
    pnl_report_id: UUID | None = Field(
        default=None, description="The P&L report that queued this run (kind pnl_roll)."
    )
    pin: dict[str, Any] | None = Field(
        default=None,
        description=(
            "A pnl_roll pass: market objects read at another version than the snapshot "
            "pins and the quotes read from another snapshot (the factor it measures)."
        ),
    )
    sensitivity: SensitivityConfig | None = Field(
        default=None, description="A ``sensitivity`` run's bump."
    )
    snapshot_warnings: list[SnapshotWarning] = Field(
        default_factory=list,
        description=(
            "The market snapshot's warnings (``snapshot_item_after_as_of``: an object dated "
            "after the snapshot's date), each with ``message`` and ``cause``."
        ),
    )
    created_at: datetime
    updated_at: datetime


class RunPage(BaseModel):
    model_config = ConfigDict(extra="forbid")

    items: list[RunResponse] = Field(default_factory=list)
    page: PageMeta


CauseType = Literal[
    "market_object_dated",
    "market_object_missing",
    "quote_missing",
    "fixing_missing",
    "invalid_market_input",
    "engine_refused",
    "engine_unavailable",
    "timed_out",
    "trade_incomplete",
    "trade_invalid",
    "trade_missing",
    "snapshot_item_after_as_of",
    "other",
]


class ErrorCause(BaseModel):
    """Why a trade has no value, as data (read from the error's code and details).

    ``type`` is always set; the other keys only when known. Show it in words
    without parsing ``message``: e.g. ``market_object_dated`` = the object
    ``object_name`` (``object_kind``) is dated ``date``, the valuation date is
    ``as_of``; ``engine_refused`` = the engine's own text in ``engine_message``.
    """

    model_config = ConfigDict(extra="allow")

    type: CauseType
    object_kind: str | None = Field(
        default=None,
        description=(
            "curve, curve_set, index, vol_surface, credit_curve, swaption_model, "
            "commodity_curve, commodity_spot_price, fx_spot, spot, snapshot, quote."
        ),
    )
    object_id: str | None = None
    object_name: str | None = Field(
        default=None, description="The object's name (looked up when the error gave its id)."
    )
    date: _Date | None = Field(
        default=None,
        description=(
            "The object's own date (market_object_dated, snapshot_item_after_as_of), the "
            "fixing date (fixing_missing) or the date the quote was read at (quote_missing)."
        ),
    )
    as_of: _Date | None = Field(default=None, description="The valuation date.")
    relation: Literal["differs", "before"] | None = Field(
        default=None,
        description=(
            "market_object_dated: ``differs`` (the object prices only at its own date) or "
            "``before`` (the valuation date is before the object's date)."
        ),
    )
    quote_id: str | None = Field(default=None, description="quote_missing: the series id.")
    index: str | None = Field(default=None, description="fixing_missing: the index.")
    where: Literal["snapshot"] | None = Field(
        default=None, description="market_object_missing: missing from the market snapshot."
    )
    snapshot_id: str | None = None
    role: str | None = None
    reason: str | None = Field(
        default=None, description="market_object_missing: what could not be read, as text."
    )
    field: str | None = Field(default=None, description="The trade or engine field concerned.")
    fields: list[str] | None = None
    value: str | None = None
    allowed: list[Any] | None = None
    engine_message: str | None = Field(
        default=None, description="engine_refused: the pricing engine's own text, verbatim."
    )
    period_index: str | None = None
    period: str | None = None
    month: str | None = None
    more: int | None = Field(
        default=None, description="How many more objects / quotes the error names."
    )


class ErrorCauseCount(ErrorCause):
    count: int = Field(description="Results of the group with this cause.")


class ResultError(BaseModel):
    model_config = ConfigDict(extra="allow")

    code: str
    message: str
    field: str | None = None
    details: list[dict[str, Any]] | None = None
    cause: ErrorCause | None = Field(
        default=None,
        description="The cause as data (``ErrorCause``), read from ``code`` and ``details``.",
    )


class RunResult(BaseModel):
    run_id: UUID
    position_id: UUID
    book_id: UUID | None = None
    book_name: str | None = None
    product_kind: str
    trade_id: UUID
    priced_trade_id: UUID | None = None
    trade_name: str | None = None
    quantity: float
    status: ResultStatus
    npv: float | None = None
    currency: str | None = None
    position_npv: float | None = Field(
        default=None, description="npv x quantity, in the trade currency."
    )
    npv_reporting: float | None = Field(
        default=None, description="position_npv in the book currency (null: no FX rate)."
    )
    reporting_currency: str | None = None
    fx_rate: float | None = None
    fx_missing: bool = False
    measures: dict[str, Any] = Field(default_factory=dict)
    flows: dict[str, Any] | None = None
    pricing_history_id: UUID | None = None
    error: ResultError | None = None
    batch_size: int | None = Field(
        default=None,
        description=(
            "Trades in the engine request that priced or refused this one (1: priced or "
            "isolated alone, after a refused batch was split)."
        ),
    )


class ResultTotals(BaseModel):
    priced: int = 0
    refused: int = 0
    failed: int = 0
    timed_out: int = 0


class RunResultPage(BaseModel):
    model_config = ConfigDict(extra="forbid")

    items: list[RunResult] = Field(default_factory=list)
    page: CountedPageMeta
    totals: ResultTotals


class SummaryBucket(BaseModel):
    key: str | None
    name: str | None = None
    count: int
    priced: int
    refused: int
    failed: int
    timed_out: int = 0
    npv: dict[str, float] = Field(
        default_factory=dict, description="Sum of position_npv by trade currency."
    )
    npv_reporting: float | None = Field(
        default=None, description="Sum in the book currency over the rows with an FX rate."
    )
    fx_missing: int = 0


class ErrorBucket(BaseModel):
    status: ResultStatus
    code: str
    count: int
    sample_message: str | None = None
    cause: ErrorCause | None = Field(
        default=None, description="The most frequent cause of the group."
    )
    causes: list[ErrorCauseCount] = Field(
        default_factory=list,
        description=(
            "The group's distinct causes with their counts, most frequent first (at most "
            f"{MAX_CAUSES}; ``causes_more`` counts the results of the others)."
        ),
    )
    causes_more: int = Field(default=0, description="Results whose cause is not listed.")
    sample_details: list[dict[str, Any]] | None = Field(
        default=None, description="``details`` of one result with the most frequent cause."
    )


class RunSummary(BaseModel):
    run_id: UUID
    status: RunStatus
    reporting_currency: str | None = None
    counts: ResultTotals
    npv_by_currency: dict[str, float] = Field(default_factory=dict)
    npv_reporting: float | None = None
    fx_missing: int = 0
    by_currency: list[SummaryBucket] = Field(default_factory=list)
    by_product: list[SummaryBucket] = Field(default_factory=list)
    by_book: list[SummaryBucket] = Field(default_factory=list)
    errors: list[ErrorBucket] = Field(default_factory=list)


# --------------------------------------------------------------------------- stored trade blocks


class TradeBlockReason(BaseModel):
    code: str = Field(description="The error code that stopped the build (e.g. a refused market).")
    count: int = Field(description="Trades of the last block build that failed with this code.")
    message: str | None = Field(default=None, description="One sample message.")


class TradeBlockProduct(BaseModel):
    product_kind: str
    trades: int = 0
    current: int = 0
    stale: int = 0
    missing: int = 0
    cannot_build: int = Field(
        default=0,
        description=(
            "Trades the book's last block build could not build (``reasons``) and that still "
            "have no current block; not counted in ``missing`` / ``stale``."
        ),
    )
    reasons: list[TradeBlockReason] = Field(default_factory=list)
    bytes: int = 0


class TradeBlockStatus(BaseModel):
    """``GET /v1/books/{id}/trade-blocks``: the book's stored blocks (sub-books included).

    ``current``: a stored block exists for the trade's present version and the
    present schema key; ``stale``: blocks exist but the trade changed since
    (or the schema key differs); ``missing``: none. A block built on another
    market context (index conventions, a CDS's as_of) counts as current here
    and is rebuilt by the run that needs the other context.
    """

    book_id: UUID
    mode: Literal["store", "off"] = Field(
        description="The runner switch ``RUN_TRADE_BLOCKS`` as this API process sees it."
    )
    mode_reason: str | None = Field(
        default=None,
        description=(
            "Why ``store`` behaves as ``off`` (``engine_schema_mismatch: ...`` or "
            "``engine_schema_unknown: ...``): the engine's ``schema_hash`` (``GET /meta``) "
            "differs from the one the platform packs for, or the engine reports none. "
            "None when ``store`` is on or ``RUN_TRADE_BLOCKS=off`` was asked."
        ),
    )
    schema_hash: str | None = Field(
        default=None, description="The engine schema the platform's blocks are packed for."
    )
    engine_schema_hash: str | None = Field(
        default=None, description="The engine's ``schema_hash`` as last read (None: absent)."
    )
    trades: int = Field(description="Distinct trades in the book and its sub-books.")
    current: int
    stale: int
    missing: int
    cannot_build: int = Field(
        default=0,
        description=(
            "Trades the last block build (``last_build_run_id``) could not build: their market "
            "cannot be assembled on that snapshot, the trade is gone, ... "
            "(``by_product[].reasons``)."
        ),
    )
    last_build_run_id: UUID | None = None
    last_build_snapshot_id: UUID | None = None
    bytes: int = Field(description="Sum of the current blocks' sizes.")
    schema_key: str
    last_built_at: datetime | None = None
    by_product: list[TradeBlockProduct] = Field(default_factory=list)


class TradeBlockBuildRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    market_snapshot_id: UUID | None = Field(
        default=None,
        description=(
            "The snapshot whose market context the blocks are built on (default: the "
            "caller's latest frozen snapshot)."
        ),
    )


class TradeBlockBuildResponse(BaseModel):
    run_id: UUID
    status: RunStatus
    market_snapshot_id: UUID


# --------------------------------------------------------------------------- sensitivities


class SensitivityPreviewRequest(BaseModel):
    """``POST /v1/runs/sensitivity-preview``: what a sensitivity run would bump."""

    model_config = ConfigDict(extra="forbid")

    book_id: UUID
    market_snapshot_id: UUID | None = Field(
        default=None, description="Default: the caller's latest frozen snapshot."
    )
    include_sub_books: bool = True
    sensitivity: SensitivityConfig | None = None


class SensitivityPreviewCurve(BaseModel):
    curve_id: UUID
    curve_name: str | None = None
    currency: str | None = None
    points: int = Field(description="Points of the curve at the snapshot's version.")
    bumpable: int = Field(description="Points a basis-point bump applies to.")
    refused: int = Field(description="Points listed as refused (prices, FX points, DFs).")
    positions: int = Field(description="Positions of the book whose market reads the curve.")
    selected: bool = Field(description="In the run's scope (``curve_ids``, or all when null).")
    scenarios: int = Field(description="Scenarios this curve adds to the run (refused included).")


class SensitivityPreview(BaseModel):
    book_id: UUID
    market_snapshot_id: UUID
    bump_bp: float
    mode: SensitivityMode
    curves: list[SensitivityPreviewCurve] = Field(
        default_factory=list,
        description="Every curve the book's trades use that the snapshot holds (by name).",
    )
    scenarios: int = Field(description="Scenarios the run would plan (refused included).")
    refused: int = Field(description="Of which refused (listed, never run).")
    limit: int = Field(description="SENSITIVITY_MAX_SCENARIOS.")
    within_limit: bool


class SensitivityRow(BaseModel):
    """One row of ``GET /v1/runs/{id}/sensitivities``.

    ``delta`` = (scenario position NPV - base position NPV) summed over the
    row's trades, in ``currency`` (the trades' currency; no FX conversion),
    for a bump of ``bump_bp``. Fields that do not apply to the ``group_by``
    are null.
    """

    key: str | None = Field(
        default=None, description="The group's key (curve id, sub-book id, product, ...)."
    )
    name: str | None = None
    curve_id: UUID | None = None
    curve_name: str | None = None
    pillar: str | None = Field(default=None, description="The quote's tenor or date label.")
    quote_index: int | None = Field(
        default=None, description="The quote's position in the curve's points."
    )
    quote_label: str | None = Field(
        default=None, description="The quote's instrument and tenor, or its market-data id."
    )
    currency: str | None = None
    delta: float
    trades: int = Field(description="Trades contributing to the row.")
    trade_id: UUID | None = None
    trade_name: str | None = None
    product_kind: str | None = None
    book_id: UUID | None = None
    book_name: str | None = None


class SensitivityPage(BaseModel):
    model_config = ConfigDict(extra="forbid")

    group_by: SensitivityGroupBy
    bump_bp: float
    mode: SensitivityMode
    items: list[SensitivityRow] = Field(default_factory=list)
    page: CountedPageMeta


class SensitivityScenario(BaseModel):
    scenario: int = Field(description="0-based; the base valuation is not a scenario.")
    curve_id: UUID
    curve_name: str | None = None
    quote_index: int | None = Field(default=None, description="Null: a parallel scenario.")
    quote_label: str | None = None
    pillar: str | None = None
    method: ScenarioMethod = Field(
        description=(
            "``patched``: the market block's bytes were changed in place; ``rebuilt``: the "
            "market block was built again with the bumped value; ``refused``: not bumped "
            "(``code`` says why); ``unused``: no re-priced trade's market uses the curve "
            "(or the run has not reached it yet)."
        )
    )
    trades: int = Field(default=0, description="Trades re-priced in the scenario.")
    failed_trades: int = Field(
        default=0, description="Trades the scenario could not re-price (``code`` = the first)."
    )
    code: str | None = None
    message: str | None = None


class SensitivityCurveTotal(BaseModel):
    curve_id: UUID
    curve_name: str | None = None
    currency: str | None = None
    quotes: int = Field(description="Quotes bumped (per_quote) on this curve.")
    parallel_sum: float = Field(
        description=(
            "per_quote: the sum of the curve's per-quote deltas; parallel: the curve's "
            "parallel delta."
        )
    )
    trades: int


class SensitivityScenarioCounts(BaseModel):
    total: int = 0
    patched: int = 0
    rebuilt: int = 0
    refused: int = 0


class SensitivitySummary(BaseModel):
    run_id: UUID
    status: RunStatus
    bump_bp: float
    mode: SensitivityMode
    base_npv_by_currency: dict[str, float] = Field(
        default_factory=dict, description="Base valuation: sum of position_npv per currency."
    )
    base_counts: ResultTotals = Field(default_factory=ResultTotals)
    curves: list[SensitivityCurveTotal] = Field(default_factory=list)
    scenarios: SensitivityScenarioCounts = Field(default_factory=SensitivityScenarioCounts)
    scenario_list: list[SensitivityScenario] = Field(default_factory=list)
    unsupported: dict[str, int] = Field(
        default_factory=dict,
        description=(
            "Priced trades per product kind whose market a curve bump cannot reach "
            "(code ``sensitivity_product_unsupported``: commodity swaps); not re-priced."
        ),
    )
    timing: SensitivityTiming = Field(default_factory=SensitivityTiming)


__all__ = [
    "DEFAULT_BATCH_SIZE",
    "BlockTiming",
    "BookValueRequest",
    "ConcurrencyAdjustment",
    "ErrorBucket",
    "ProductTiming",
    "ResultError",
    "ResultStatus",
    "ResultTotals",
    "RunConcurrency",
    "RunConfig",
    "RunCreate",
    "RunKind",
    "RunPage",
    "RunProgress",
    "RunResponse",
    "RunResult",
    "RunResultPage",
    "RunStatus",
    "RunSummary",
    "RunTiming",
    "ScenarioMethod",
    "SensitivityConfig",
    "SensitivityCurveTotal",
    "SensitivityGroupBy",
    "SensitivityMode",
    "SensitivityPage",
    "SensitivityPreview",
    "SensitivityPreviewCurve",
    "SensitivityPreviewRequest",
    "SensitivityRow",
    "SensitivityScenario",
    "SensitivityScenarioCounts",
    "SensitivitySummary",
    "SensitivityTiming",
    "SummaryBucket",
    "TradeBlockBuildRequest",
    "TradeBlockBuildResponse",
    "TradeBlockProduct",
    "TradeBlockReason",
    "TradeBlockStatus",
]
