"""Async ingest + snapshot-build pipeline.

The pipeline orchestration is async (we hold a single ``AsyncEngine``
from :func:`quantra_common.db.make_md_engine` for all writes — the
``md_rw`` pool), but the vendor connectors stay synchronous and
are run via :func:`asyncio.to_thread` so the event loop is never
blocked by network I/O.

SQL targets the ``md.*`` schema. Bound parameters use
``md_rw``'s pinned ``search_path`` so table names are
unqualified in the statements; that keeps the SQL one rename away
from a future schema reshuffle and matches what the lifted MD read
service does on the read side.

Notably:

* ``md.canonical_ids`` replaces legacy ``canonical_instruments``.
* ``md.quote_points`` PK is ``(canonical_id, as_of)`` — drops
  ``source`` from the conflict key; late vendor corrections upsert
  in place with a trigger-bumped ``ingested_at``.
* ``md.snapshot_quotes`` writes fire the ``md.bump_snapshot_etag``
  STATEMENT-level trigger, which rolls a fresh
  ``snapshots.version_etag`` per write batch.
"""

from __future__ import annotations

import asyncio
import json
import uuid
from collections.abc import Awaitable, Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from datetime import UTC, date, datetime
from pathlib import Path
from typing import Any, Final, Protocol

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncEngine

from quantra_common.db import make_md_engine
from quantra_common.logging import get_logger
from quantra_common.public_data import BOE_DATA_OFF_REASON, boe_data_enabled
from quantra_common.settings.base import Settings
from quantra_md_ingester.canonical import validate_canonical_id
from quantra_md_ingester.connectors import (
    BoeAdapter,
    BoeGovtCurveAdapter,
    BoeOisCurveAdapter,
    EcbAdapter,
    FredAdapter,
    IndexClosesAdapter,
    SyntheticAdapter,
    TreasuryAdapter,
)
from quantra_md_ingester.models import QuoteRecord
from quantra_md_ingester.specs import (
    default_boe_config_path,
    default_boe_govt_curve_config_path,
    default_boe_ois_curve_config_path,
    default_ecb_config_paths,
    default_fred_config_paths,
    default_index_close_config_paths,
    default_synthetic_config_paths,
    default_synthetic_fixings_config_paths,
    default_treasury_config_paths,
    load_boe_govt_curve_series,
    load_boe_ois_curve_series,
    load_boe_series,
    load_ecb_series,
    load_fred_series,
    load_index_close_series,
    load_synthetic_series,
    load_treasury_series,
)
from quantra_md_ingester.writer import (
    upsert_canonical,
    upsert_quote,
    upsert_vendor_mapping,
)

logger = get_logger(__name__)

# Connector identifiers, matched exactly to the legacy ``--sources`` CLI
# values so configs and snapshots remain interchangeable across the lift.
# ``synthetic`` is in the *allow-list* (``ALL_SOURCES`` — what
# ``--source synthetic`` validates against) but NOT in ``DEFAULT_SOURCES``
# (what a bare ``run`` / ``ingest`` with no ``--source`` pulls). That keeps
# demo synthetic data strictly opt-in so it never silently mixes into a
# real-vendor ingest run.
DEFAULT_SOURCES: Final[frozenset[str]] = frozenset({"fred", "ecb", "boe", "treasury"})
# ``boe_ois`` (real GBP SONIA OIS curve) and ``synthetic`` are both
# opt-in via an explicit ``--source`` so a bare vendor ingest run's surface
# stays unchanged; the compose files schedule the OIS pull separately.
# ``index_closes`` (keyless public index closes) is opt-in too: index levels
# are the property of their index providers, so the source runs only when
# it is named explicitly.
INDEX_CLOSE_SOURCE: Final[str] = "index_closes"
# ``synthetic_fixings``: synthetic daily index fixings over the whole window
# (Euribor has no free daily publisher); opt-in, scheduled by the compose files.
SYNTHETIC_FIXINGS_SOURCE: Final[str] = "synthetic_fixings"
# ``boe_sonia``: the SONIA daily fixing alone (the ``boe`` source also reads the
# gilt curve workbooks), for a long fixings backfill without the curve archive.
BOE_SONIA_SOURCE: Final[str] = "boe_sonia"
# The Bank of England sources run only when ``QUANTRA_BOE_DATA=1``; otherwise
# each one is reported ``skipped`` (exit status unaffected), like FRED without
# a key. See ``quantra_common.public_data``.
BOE_SOURCES: Final[frozenset[str]] = frozenset({"boe", "boe_ois", BOE_SONIA_SOURCE})
ALL_SOURCES: Final[frozenset[str]] = DEFAULT_SOURCES | frozenset(
    {"synthetic", "boe_ois", INDEX_CLOSE_SOURCE, SYNTHETIC_FIXINGS_SOURCE, BOE_SONIA_SOURCE}
)

DEFAULT_SNAPSHOT_NAME: Final[str] = "PUBLIC_USD_EOD"


# ---------------------------------------------------------------------------
# Connector fetch — sync work wrapped onto a thread.
# ---------------------------------------------------------------------------


# ``QuoteFetcher`` is the dependency-injection seam the tests use to
# replace network calls with deterministic fixtures.
QuoteFetcher = Callable[
    [set[str], date, date],
    Awaitable[list[QuoteRecord]],
]


class _Adapter(Protocol):
    errors: list[dict[str, str]]

    def fetch_series(
        self, specs: Sequence[Any], as_of: date, start_date: date | None = None
    ) -> list[QuoteRecord]: ...


@dataclass(slots=True)
class SourceReport:
    """What one source produced in one run.

    ``expected`` lists every configured canonical id the source was asked
    for; a configured series that returns no row in the window is
    ``missing``. ``errors`` holds per-series and source-level failures.
    ``skipped`` is set when the source could not run at all for a reason
    that is not a failure (for example FRED without an API key).
    """

    source: str
    expected: tuple[str, ...] = ()
    quotes: list[QuoteRecord] = field(default_factory=list)
    errors: list[dict[str, str]] = field(default_factory=list)
    skipped: str | None = None

    @property
    def missing(self) -> list[str]:
        if self.skipped is not None:
            return []
        got = {q.canonical_id for q in self.quotes}
        return sorted(set(self.expected) - got)

    @property
    def status(self) -> str:
        """``success`` / ``partial`` / ``failed`` / ``skipped`` (``md.ingestion_log``)."""

        if self.skipped is not None:
            return "skipped"
        if not self.quotes and (self.expected or self.errors):
            return "failed"
        if self.missing or self.errors:
            return "partial"
        return "success"

    @property
    def ok(self) -> bool:
        return self.status in {"success", "skipped"}

    def as_dict(self) -> dict[str, object]:
        return {
            "status": self.status,
            "rows": len(self.quotes),
            "missing": self.missing,
            "errors": list(self.errors),
            "skipped": self.skipped,
        }


async def fetch_sources(
    sources: set[str],
    as_of: date,
    start: date,
    *,
    index_close_files: Mapping[str, Path] | None = None,
    include_restricted: bool = False,
    boe_enabled: bool | None = None,
) -> list[SourceReport]:
    """Fetch every requested source and report per source.

    A source that raises (network down, file layout changed) is reported as
    failed and the other sources still run. Adapters are synchronous
    (urllib + stdlib parsers) and run on a worker thread. The Bank of England
    sources are skipped unless ``boe_enabled`` (default: ``QUANTRA_BOE_DATA``).
    """

    sources, reports = _skip_boe_unless_enabled(sources, boe_enabled)

    if "fred" in sources:
        reports.append(await _fetch_fred(as_of, start, include_restricted=include_restricted))

    if "ecb" in sources:
        ecb_specs = _coalesce_specs(default_ecb_config_paths(), load_ecb_series)
        reports.append(await _run_adapter("ecb", EcbAdapter(), ecb_specs, as_of, start))

    if "boe" in sources:
        # Two feeds: the SONIA daily series (IADB) and the gilt zero curve.
        boe = SourceReport(source="boe")
        boe_path = default_boe_config_path()
        if boe_path.exists():
            _merge(
                boe,
                await _run_adapter("boe", BoeAdapter(), load_boe_series(boe_path), as_of, start),
            )
        curve_path = default_boe_govt_curve_config_path()
        if curve_path.exists():
            curve_specs = load_boe_govt_curve_series(curve_path)
            _merge(boe, await _run_adapter("boe", BoeGovtCurveAdapter(), curve_specs, as_of, start))
        reports.append(boe)

    if BOE_SONIA_SOURCE in sources and "boe" not in sources:
        sonia_path = default_boe_config_path()
        sonia_specs = load_boe_series(sonia_path) if sonia_path.exists() else []
        reports.append(
            await _run_adapter(BOE_SONIA_SOURCE, BoeAdapter(), sonia_specs, as_of, start)
        )

    if "boe_ois" in sources:
        path = default_boe_ois_curve_config_path()
        ois_specs = load_boe_ois_curve_series(path) if path.exists() else []
        reports.append(await _run_adapter("boe_ois", BoeOisCurveAdapter(), ois_specs, as_of, start))

    if INDEX_CLOSE_SOURCE in sources:
        reports.append(await _fetch_index_closes(as_of, start, index_close_files))

    if "treasury" in sources:
        ust_specs = _coalesce_specs(default_treasury_config_paths(), load_treasury_series)
        reports.append(await _run_adapter("treasury", TreasuryAdapter(), ust_specs, as_of, start))

    if "synthetic" in sources:
        # No network; the adapter generates deterministic standing values.
        syn_specs = _coalesce_specs(default_synthetic_config_paths(), load_synthetic_series)
        reports.append(await _run_adapter("synthetic", SyntheticAdapter(), syn_specs, as_of, start))

    if SYNTHETIC_FIXINGS_SOURCE in sources:
        fix_specs = _coalesce_specs(default_synthetic_fixings_config_paths(), load_synthetic_series)
        reports.append(
            await _run_adapter(
                SYNTHETIC_FIXINGS_SOURCE, SyntheticAdapter(), fix_specs, as_of, start
            )
        )
    return reports


def _skip_boe_unless_enabled(
    sources: set[str], enabled: bool | None
) -> tuple[set[str], list[SourceReport]]:
    """Drop the Bank of England sources unless switched on; report them skipped."""

    if boe_data_enabled() if enabled is None else enabled:
        return sources, []
    skipped: list[SourceReport] = []
    for name in sorted(sources & BOE_SOURCES):
        logger.info("md_ingester.source_skipped", source=name, reason=BOE_DATA_OFF_REASON)
        skipped.append(SourceReport(source=name, skipped=BOE_DATA_OFF_REASON))
    return sources - BOE_SOURCES, skipped


async def fetch_quotes_default(
    sources: set[str],
    as_of: date,
    start: date,
    *,
    index_close_files: Mapping[str, Path] | None = None,
    include_restricted: bool = False,
) -> list[QuoteRecord]:
    """Flat list of the quotes :func:`fetch_sources` returns (``QuoteFetcher`` shape)."""

    reports = await fetch_sources(
        sources,
        as_of,
        start,
        index_close_files=index_close_files,
        include_restricted=include_restricted,
    )
    return [q for report in reports for q in report.quotes]


async def _run_adapter(
    source: str,
    adapter: _Adapter,
    specs: Sequence[Any],
    as_of: date,
    start: date,
) -> SourceReport:
    expected = tuple(spec.canonical_id for spec in specs)
    if not specs:
        return SourceReport(source=source)
    try:
        quotes: list[QuoteRecord] = await asyncio.to_thread(
            adapter.fetch_series, specs, as_of, start
        )
    except Exception as exc:
        logger.warning(
            "md_ingester.source_failed",
            source=source,
            error_class=type(exc).__name__,
            error=str(exc),
        )
        return SourceReport(
            source=source,
            expected=expected,
            errors=[{"error": f"{type(exc).__name__}: {exc}"}],
        )
    errors = list(adapter.errors)
    return SourceReport(source=source, expected=expected, quotes=quotes, errors=errors)


def _merge(into: SourceReport, other: SourceReport) -> None:
    into.expected = (*into.expected, *other.expected)
    into.quotes.extend(other.quotes)
    into.errors.extend(other.errors)


async def _fetch_fred(as_of: date, start: date, *, include_restricted: bool) -> SourceReport:
    specs = _coalesce_specs(
        default_fred_config_paths(include_restricted=include_restricted), load_fred_series
    )
    adapter = FredAdapter()
    if not adapter.api_key:
        # Not a failure: FRED needs a free API key and a default install has
        # none. One line, exit status unaffected.
        reason = "FRED_API_KEY is not set"
        logger.info("md_ingester.source_skipped", source="fred", reason=reason)
        return SourceReport(source="fred", skipped=reason)
    return await _run_adapter("fred", adapter, specs, as_of, start)


async def _fetch_index_closes(
    as_of: date,
    start: date,
    files: Mapping[str, Path] | None,
) -> SourceReport:
    """Fetch the keyless public index closes (opt-in ``index_closes`` source)."""

    specs = _coalesce_specs(default_index_close_config_paths(), load_index_close_series)
    if files:
        # Offline run: only the series given a local file are expected.
        specs = [s for s in specs if s.vendor_id in files]
    return await _run_adapter(
        INDEX_CLOSE_SOURCE, IndexClosesAdapter(file_overrides=files), specs, as_of, start
    )


def _coalesce_specs[T](
    paths: tuple[Path, ...],
    loader: Callable[[Path], list[T]],
) -> list[T]:
    specs: list[T] = []
    for path in paths:
        if path.exists():
            specs.extend(loader(path))
    return specs


# ---------------------------------------------------------------------------
# Public pipeline entry points.
# ---------------------------------------------------------------------------


@dataclass(slots=True)
class IngestResult:
    """Counters and per-source outcome returned by :func:`ingest_quotes`."""

    fetched: int
    upserted: int
    skipped_invalid_canonical_id: int
    sources: dict[str, dict[str, object]] = field(default_factory=dict)

    @property
    def ok(self) -> bool:
        """True when every source ran (or was skipped) without a missing series."""

        return all(info.get("status") in {"success", "skipped"} for info in self.sources.values())

    def as_dict(self) -> dict[str, object]:
        return {
            "fetched": self.fetched,
            "upserted": self.upserted,
            "skipped_invalid_canonical_id": self.skipped_invalid_canonical_id,
            "ok": self.ok,
            "sources": self.sources,
        }


@dataclass(slots=True)
class SnapshotBuildResult:
    """Counters returned by :func:`build_snapshot`."""

    snapshot_id: uuid.UUID
    name: str
    as_of: datetime
    quotes_written: int
    quotes_changed: int
    version_etag_before: str | None
    version_etag_after: str


@dataclass(slots=True)
class PipelineResult:
    """Combined result of :func:`run_pipeline`."""

    ingest: IngestResult
    snapshot: SnapshotBuildResult


async def ingest_quotes(
    *,
    engine: AsyncEngine,
    as_of: date,
    start_date: date | None = None,
    sources: set[str] | None = None,
    fetcher: QuoteFetcher | None = None,
    index_close_files: Mapping[str, Path] | None = None,
    include_restricted: bool = False,
    record_log: bool = True,
) -> IngestResult:
    """Fetch + upsert quotes for ``sources`` between ``start_date`` and ``as_of``.

    This is the ``ingest`` / ``backfill`` CLI surface. It writes to
    ``canonical_ids``, ``vendor_mappings`` and ``quote_points``, then one
    ``ingestion_log`` row per source (status, row count, missing series,
    errors). No snapshot is built.

    With the default fetcher each source is reported separately: a source
    that fails does not stop the others, and the result's ``ok`` is false
    when any source failed or any configured series returned no row. A
    custom ``fetcher`` (tests) is reported as one source with no expected
    series and may raise; the exception propagates after a ``failed`` log
    row is written.
    """

    start = start_date or as_of
    if start > as_of:
        msg = f"start_date ({start.isoformat()}) cannot be after as_of ({as_of.isoformat()})"
        raise RuntimeError(msg)
    selected = _normalize_sources(sources)
    started_at = datetime.now(UTC)
    if fetcher is None:
        reports = await fetch_sources(
            selected,
            as_of,
            start,
            index_close_files=index_close_files,
            include_restricted=include_restricted,
        )
    else:
        # The fetch happens before any write transaction, so a failure here
        # cannot corrupt ``md.quote_points``; the exception is re-raised so
        # the exit status surfaces it.
        label = ",".join(sorted(selected))
        try:
            quotes = await fetcher(selected, as_of, start)
        except Exception as exc:
            logger.error(
                "md_ingester.ingest.failed",
                as_of=as_of.isoformat(),
                start_date=start.isoformat(),
                sources=sorted(selected),
                error_class=type(exc).__name__,
                error_message=str(exc),
            )
            if record_log:
                failed = SourceReport(
                    source=label, errors=[{"error": f"{type(exc).__name__}: {exc}"}]
                )
                await _record_ingestion_log(engine, [failed], as_of, start, started_at)
            raise
        reports = [SourceReport(source=label, quotes=quotes)]

    quotes = [q for report in reports for q in report.quotes]
    fetched = len(quotes)
    upserted, skipped = await _write_quote_batch(engine, quotes)
    if record_log:
        await _record_ingestion_log(engine, reports, as_of, start, started_at)
    result = IngestResult(
        fetched=fetched,
        upserted=upserted,
        skipped_invalid_canonical_id=skipped,
        sources={report.source: report.as_dict() for report in reports},
    )
    log = logger.info if result.ok else logger.warning
    log(
        "md_ingester.ingest.complete",
        as_of=as_of.isoformat(),
        start_date=start.isoformat(),
        sources=sorted(selected),
        fetched=fetched,
        upserted=upserted,
        skipped_invalid_canonical_id=skipped,
        ok=result.ok,
        status={report.source: report.status for report in reports},
    )
    return result


_INSERT_LOG_SQL: Final[str] = """
    INSERT INTO ingestion_log
      (vendor, source, started_at, finished_at, status, row_count, error_count,
       errors, meta)
    VALUES
      (:vendor, :source, :started_at, now(), :status, :row_count, :error_count,
       CAST(:errors AS JSONB), CAST(:meta AS JSONB))
"""


async def _record_ingestion_log(
    engine: AsyncEngine,
    reports: Sequence[SourceReport],
    as_of: date,
    start: date,
    started_at: datetime,
) -> None:
    """Write one ``md.ingestion_log`` row per source. Never masks the run."""

    window = f"{start.isoformat()}..{as_of.isoformat()}"
    try:
        async with engine.begin() as conn:
            for report in reports:
                missing = report.missing
                errors = list(report.errors)
                errors.extend({"canonical_id": cid, "error": "no row in window"} for cid in missing)
                await conn.execute(
                    text(_INSERT_LOG_SQL),
                    {
                        "vendor": report.source,
                        "source": window,
                        "started_at": started_at,
                        "status": report.status,
                        "row_count": len(report.quotes),
                        "error_count": len(errors),
                        "errors": json.dumps(errors),
                        "meta": json.dumps(
                            {
                                "as_of": as_of.isoformat(),
                                "start_date": start.isoformat(),
                                "expected_series": len(report.expected),
                                "missing": missing,
                                "skipped": report.skipped,
                            }
                        ),
                    },
                )
    except Exception as exc:
        logger.warning(
            "md_ingester.ingestion_log.write_failed",
            error_class=type(exc).__name__,
            error=str(exc),
        )


async def build_snapshot(
    *,
    engine: AsyncEngine,
    as_of: date,
    snapshot_name: str = DEFAULT_SNAPSHOT_NAME,
) -> SnapshotBuildResult:
    """Rebuild the ``snapshot_name`` snapshot for ``as_of`` from current quotes.

    Picks the latest ``quote_points`` row per ``canonical_id`` with
    ``as_of <= :as_of`` (the same query the legacy worker used) and
    writes the resulting row set as the snapshot's contents. The
    STATEMENT-level ``md.bump_snapshot_etag`` trigger fires on the
    ``DELETE`` + ``INSERT`` we issue, so ``version_etag`` is fresh
    once the transaction commits.
    """

    as_of_dt = _as_utc_datetime(as_of)

    async with engine.begin() as conn:
        existing_etag = (
            await conn.execute(
                text(
                    """
                    SELECT version_etag FROM snapshots
                    WHERE name = :name AND as_of = :as_of
                    """
                ),
                {"name": snapshot_name, "as_of": as_of_dt},
            )
        ).scalar_one_or_none()

        explicit_id = uuid.uuid4()
        row = (
            await conn.execute(
                text(
                    """
                    INSERT INTO snapshots (id, name, as_of, status, meta)
                    VALUES (:id, :name, :as_of, 'ready', '{}'::jsonb)
                    ON CONFLICT (name, as_of)
                    DO UPDATE SET status = EXCLUDED.status
                    RETURNING id
                    """
                ),
                {"id": explicit_id, "name": snapshot_name, "as_of": as_of_dt},
            )
        ).first()
        if row is None:
            msg = "snapshots upsert returned no row — unexpected"
            raise RuntimeError(msg)
        snapshot_id = row.id

        # Capture the prior (canonical_id -> value) map before DELETE so
        # we can compute ``quotes_changed`` after the rebuild — the
        # operational signal for "did the etag bump correspond to a real
        # value change?". A no-op rebuild still
        # advances ``version_etag`` (trigger fires per statement,
        # not per content delta) and we want telemetry to disambiguate.
        prior_rows = (
            await conn.execute(
                text(
                    """
                    SELECT canonical_id, value
                    FROM snapshot_quotes
                    WHERE snapshot_id = :snapshot_id
                    """
                ),
                {"snapshot_id": snapshot_id},
            )
        ).all()
        prior_values: dict[str, float] = {row.canonical_id: float(row.value) for row in prior_rows}

        await conn.execute(
            text("DELETE FROM snapshot_quotes WHERE snapshot_id = :snapshot_id"),
            {"snapshot_id": snapshot_id},
        )
        result = await conn.execute(
            text(
                """
                INSERT INTO snapshot_quotes
                  (snapshot_id, canonical_id, value, resolved_as_of, source,
                   vendor_id, meta)
                SELECT :snapshot_id,
                       latest.canonical_id,
                       latest.value,
                       latest.as_of,
                       latest.source,
                       latest.vendor_id,
                       jsonb_build_object(
                         'source', latest.source,
                         'vendor_id', latest.vendor_id,
                         'as_of', latest.as_of
                       )
                FROM (
                  SELECT DISTINCT ON (canonical_id)
                         canonical_id, value, source, vendor_id, as_of
                  FROM quote_points
                  WHERE as_of <= :as_of
                  ORDER BY canonical_id, as_of DESC
                ) latest
                """
            ),
            {"snapshot_id": snapshot_id, "as_of": as_of_dt},
        )
        quotes_written = result.rowcount or 0

        new_rows = (
            await conn.execute(
                text(
                    """
                    SELECT canonical_id, value
                    FROM snapshot_quotes
                    WHERE snapshot_id = :snapshot_id
                    """
                ),
                {"snapshot_id": snapshot_id},
            )
        ).all()
        new_values: dict[str, float] = {row.canonical_id: float(row.value) for row in new_rows}
        quotes_changed = _diff_count(prior_values, new_values)

        new_etag: str = (
            await conn.execute(
                text("SELECT version_etag FROM snapshots WHERE id = :id"),
                {"id": snapshot_id},
            )
        ).scalar_one()

    logger.info(
        "md_ingester.snapshot.built",
        snapshot_id=str(snapshot_id),
        name=snapshot_name,
        as_of=as_of.isoformat(),
        quotes_written=quotes_written,
        quotes_changed=quotes_changed,
        version_etag_before=existing_etag,
        version_etag_after=new_etag,
    )
    return SnapshotBuildResult(
        snapshot_id=snapshot_id,
        name=snapshot_name,
        as_of=as_of_dt,
        quotes_written=quotes_written,
        quotes_changed=quotes_changed,
        version_etag_before=existing_etag,
        version_etag_after=new_etag,
    )


async def run_pipeline(
    *,
    engine: AsyncEngine,
    as_of: date,
    start_date: date | None = None,
    sources: set[str] | None = None,
    snapshot_name: str = DEFAULT_SNAPSHOT_NAME,
    fetcher: QuoteFetcher | None = None,
) -> PipelineResult:
    """Run ``ingest_quotes`` then ``build_snapshot`` against the same engine.

    This is the legacy ``worker.py`` entry point — same SQL effects,
    same default sources, same ``--snapshot-name`` default. Splitting
    ingest and snapshot-build into separate transactions matches the
    new trigger semantics: the snapshot rebuild produces one
    ``version_etag`` bump per affected snapshot rather than mingling
    quote upserts with snapshot writes.
    """

    ingest_result = await ingest_quotes(
        engine=engine,
        as_of=as_of,
        start_date=start_date,
        sources=sources,
        fetcher=fetcher,
    )
    snapshot_result = await build_snapshot(engine=engine, as_of=as_of, snapshot_name=snapshot_name)
    return PipelineResult(ingest=ingest_result, snapshot=snapshot_result)


# ---------------------------------------------------------------------------
# Engine plumbing (kept tiny so tests can build their own engine).
# ---------------------------------------------------------------------------


def build_engine(settings: Settings | None = None) -> AsyncEngine:
    """Return an ``md_rw`` async engine ready for the pipeline to write through."""

    return make_md_engine(role="rw", settings=settings)


# ---------------------------------------------------------------------------
# Internals.
# ---------------------------------------------------------------------------


def _normalize_sources(sources: Iterable[str] | None) -> set[str]:
    if sources is None:
        # Bare invocations pull the real-vendor default set only; synthetic
        # is opt-in via an explicit ``--source synthetic``.
        return set(DEFAULT_SOURCES)
    normalized = {canonical_source_name(s) for s in sources if s.strip()}
    if not normalized:
        msg = "At least one source must be provided"
        raise RuntimeError(msg)
    unknown = normalized.difference(ALL_SOURCES)
    if unknown:
        msg = f"Unsupported source(s): {', '.join(sorted(unknown))}"
        raise RuntimeError(msg)
    return normalized


def canonical_source_name(raw: str) -> str:
    """Normalise one ``--source`` token (case, whitespace)."""

    return raw.strip().lower()


async def _write_quote_batch(
    engine: AsyncEngine,
    quotes: Sequence[QuoteRecord],
) -> tuple[int, int]:
    upserted = 0
    skipped = 0
    async with engine.begin() as conn:
        for quote in quotes:
            if not validate_canonical_id(quote.canonical_id):
                skipped += 1
                continue
            await upsert_canonical(
                conn,
                quote.canonical_id,
                units=quote.units,
                description=quote.description,
                frequency=quote.frequency,
            )
            await upsert_vendor_mapping(conn, quote)
            await upsert_quote(conn, quote)
            upserted += 1
    return upserted, skipped


def _as_utc_datetime(value: date) -> datetime:
    return datetime(value.year, value.month, value.day, tzinfo=UTC)


def _diff_count(
    prior: dict[str, float],
    new: dict[str, float],
) -> int:
    """Count canonical_ids whose snapshot contribution actually changed.

    A canonical_id contributes one to ``quotes_changed`` if it is added,
    removed, or has a different value. First builds (``prior`` empty)
    count every newly written row as changed.
    """

    changed = 0
    seen: set[str] = set()
    for cid, value in new.items():
        seen.add(cid)
        if prior.get(cid) != value:
            changed += 1
    for cid in prior:
        if cid not in seen:
            changed += 1
    return changed
