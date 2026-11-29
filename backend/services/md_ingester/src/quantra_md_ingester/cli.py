"""``argparse`` CLI for the MD ingester.

Subcommands are routed through a clean stdlib ``argparse`` parser (no
Click/Typer dependency) because every subcommand has the same handful of
flags and the added libraries would be the largest dependency in the
service.

Subcommand semantics:

* ``ingest``      — fetch quotes for the given window and upsert them.
                    No snapshot. Scheduled runs pass ``--lookback-days N``
                    so the window always covers feeds that publish a few
                    days late (and the previous month's last days).
* ``backfill``    — alias for ``ingest`` that requires ``--start-date``
                    explicitly so a multi-day pull is intentional.
* ``build-snapshot`` — rebuild the named snapshot from data already in
                       ``quote_points``. Fires the trigger.
* ``option-eod``  — load an end-of-day option quote file into the optional
                    ``md.option_eod_quotes`` table (no catalog entry).
* ``roll-curve-dates`` — bump the MD-backed demo curves' reference_date
                         to the latest ingested business day.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import sys
from collections.abc import Sequence
from dataclasses import asdict
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from typing import Final

from sqlalchemy.ext.asyncio import AsyncEngine

from quantra_common.logging import configure_logging, get_logger
from quantra_md_ingester.option_eod import load_option_eod_file
from quantra_md_ingester.pipeline import (
    ALL_SOURCES,
    DEFAULT_SNAPSHOT_NAME,
    DEFAULT_SOURCES,
    SnapshotBuildResult,
    build_engine,
    build_snapshot,
    canonical_source_name,
    ingest_quotes,
)
from quantra_md_ingester.roll import (
    DEFAULT_ROLL_OWNER_UID,
    build_app_rw_engine,
    roll_curve_dates,
    roll_seed_examples,
)
from quantra_md_ingester.settings import MdIngesterSettings, get_md_ingester_settings

logger = get_logger(__name__)

# Bare invocations default to the real-vendor set; ``synthetic`` is
# opt-in via an explicit ``--source synthetic`` so demo data never silently
# mixes into a real-vendor run. The allow-list (validated against) still
# includes it.
_DEFAULT_SOURCES_STR: Final[str] = ",".join(sorted(DEFAULT_SOURCES))
_ALLOWED_SOURCES_STR: Final[str] = ",".join(sorted(ALL_SOURCES))


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="quantra-md-ingester",
        description=(
            "Scheduled-worker entry point for vendor market-data ingestion. "
            "Writes only to md.* via the md_rw pool (quantra_common.db)."
        ),
    )
    subparsers = parser.add_subparsers(dest="command", required=True)

    ingest_p = subparsers.add_parser(
        "ingest",
        help="Fetch and upsert quotes for the given window (no snapshot).",
    )
    _add_window_args(ingest_p)
    _add_sources_arg(ingest_p)
    _add_file_arg(ingest_p)
    _add_run_args(ingest_p)

    backfill_p = subparsers.add_parser(
        "backfill",
        help=("Fetch and upsert quotes for an explicit historical window. Requires --start-date."),
    )
    _add_window_args(backfill_p, require_start=True)
    _add_sources_arg(backfill_p)
    _add_file_arg(backfill_p)
    _add_run_args(backfill_p)

    snap_p = subparsers.add_parser(
        "build-snapshot",
        help="Rebuild a named snapshot from data already in quote_points.",
    )
    # ``--as-of`` defaults to today's UTC date so a scheduled job can
    # declare a bare ``build-snapshot`` command (no per-tick date
    # injection). Historical rebuilds still pass ``--as-of`` explicitly.
    snap_p.add_argument("--as-of", default=None, type=_parse_date)
    snap_p.add_argument("--snapshot-name", default=DEFAULT_SNAPSHOT_NAME)

    eod_p = subparsers.add_parser(
        "option-eod",
        help=(
            "Load an end-of-day option quote CSV into md.option_eod_quotes (no "
            "catalog entry; such files are usually licensed). Replaces the file's "
            "(quote_date, underlying) slices."
        ),
    )
    eod_p.add_argument("--file", required=True, type=Path, help="Option EOD CSV path.")
    eod_p.add_argument(
        "--order-ref", default=None, help="Your data order or invoice reference, e.g. ORDER-0001."
    )
    eod_p.add_argument(
        "--allow-multi-day",
        action="store_true",
        help="Accept a file whose rows carry more than one quote_date.",
    )
    eod_p.add_argument("--dry-run", action="store_true", help="Parse and report; write nothing.")

    roll_p = subparsers.add_parser(
        "roll-curve-dates",
        help=(
            "Bump the real MD-backed demo curves' reference_date to the latest "
            "ingested business day for the series they reference (run AFTER the "
            "real ingests). Marker- and owner-scoped; idempotent."
        ),
    )
    roll_p.add_argument(
        "--owner-uid",
        default=None,
        help=(
            "Owner of the curves to roll. Defaults to QUANTRA_ROLL_OWNER_UID, "
            f"then {DEFAULT_ROLL_OWNER_UID!r} (the bundle's implicit dev-user)."
        ),
    )
    roll_p.add_argument(
        "--examples-date",
        default=None,
        help=(
            "Roll the seeded demo examples (seed_example marker) to this date "
            "(YYYY-MM-DD) instead of the latest ingested BoE OIS / any-series date."
        ),
    )
    roll_p.add_argument(
        "--no-examples",
        action="store_true",
        help="Roll only the MD-backed curves; leave the seeded demo examples alone.",
    )

    return parser


def _add_window_args(parser: argparse.ArgumentParser, *, require_start: bool = False) -> None:
    parser.add_argument(
        "--as-of",
        default=None,
        type=_parse_date,
        help="End date of the window (UTC, YYYY-MM-DD). Defaults to today.",
    )
    parser.add_argument(
        "--start-date",
        required=require_start,
        default=None,
        type=_parse_date,
        help=(
            "Start date of the window (UTC, YYYY-MM-DD). Defaults to --as-of "
            "for a one-day window unless --lookback-days or --since-month-start "
            "is given."
        ),
    )
    parser.add_argument(
        "--lookback-days",
        type=_non_negative_int,
        default=None,
        metavar="N",
        help=(
            "Start the window N calendar days before --as-of (ignored when "
            "--start-date is given). Most feeds publish one to three business "
            "days late and monthly series in arrears; scheduled runs use 10 so "
            "every run re-reads the recent past, including the previous "
            "month's last days. Re-ingesting a day is idempotent."
        ),
    )
    parser.add_argument(
        "--since-month-start",
        action="store_true",
        help=(
            "Also start the window no later than the first of --as-of's "
            "month when --start-date is not given (combined with "
            "--lookback-days, the earlier start wins). Prefer --lookback-days."
        ),
    )


def _add_file_arg(parser: argparse.ArgumentParser) -> None:
    parser.add_argument(
        "--file",
        dest="files",
        action="append",
        default=None,
        metavar="[VENDOR_ID=]PATH",
        help=(
            "Offline fallback for --source index_closes: read the index-history "
            "CSV from PATH instead of the public URL. Bare PATH applies when the "
            "config has a single series; otherwise prefix the vendor id "
            "(e.g. RUT=/data/RUT_History.csv, NASDAQ100=/data/fredgraph.csv). "
            "Repeatable. With --file only the given series are read (no network)."
        ),
    )


def _add_run_args(parser: argparse.ArgumentParser) -> None:
    parser.add_argument(
        "--best-effort",
        action="store_true",
        help=(
            "Exit 0 even when a feed is unreachable or a configured series "
            "returned no row; each problem is printed on one line. For "
            "start-up runs that must not block the rest of the stack. Without "
            "it the command exits 2 on any failed source or missing series."
        ),
    )
    parser.add_argument(
        "--include-restricted",
        action="store_true",
        default=None,
        help=(
            "Also ingest the FRED series whose owners restrict reproduction "
            "(equity index levels, volatility indices, index-provider spreads). "
            "Default: the MD_INCLUDE_RESTRICTED_SERIES environment variable, "
            "else off. Enable only where your use is covered by their terms."
        ),
    )


def _non_negative_int(raw: str) -> int:
    try:
        value = int(raw)
    except ValueError as exc:
        msg = f"Invalid number '{raw}'."
        raise argparse.ArgumentTypeError(msg) from exc
    if value < 0:
        msg = f"Expected a number >= 0, got {value}."
        raise argparse.ArgumentTypeError(msg)
    return value


def _include_restricted(args: argparse.Namespace) -> bool:
    flag = getattr(args, "include_restricted", None)
    if flag is not None:
        return bool(flag)
    raw = os.environ.get("MD_INCLUDE_RESTRICTED_SERIES", "")
    return raw.strip().lower() in {"1", "true", "yes", "on"}


def _parse_files(raw: Sequence[str] | None) -> dict[str, Path] | None:
    if not raw:
        return None
    from quantra_md_ingester.specs import (  # noqa: PLC0415 - CLI-only path
        default_index_close_config_paths,
        load_index_close_series,
    )

    vendor_ids = [
        spec.vendor_id
        for path in default_index_close_config_paths()
        if path.exists()
        for spec in load_index_close_series(path)
    ]
    out: dict[str, Path] = {}
    for item in raw:
        if "=" in item:
            vendor_id, _, path = item.partition("=")
            out[vendor_id.strip()] = Path(path.strip())
        elif len(vendor_ids) == 1:
            out[vendor_ids[0]] = Path(item)
        else:
            msg = f"--file {item!r}: prefix the vendor id (one of {vendor_ids})"
            raise RuntimeError(msg)
    return out


def _add_sources_arg(parser: argparse.ArgumentParser) -> None:
    parser.add_argument(
        "--source",
        "--sources",
        dest="sources",
        default=_DEFAULT_SOURCES_STR,
        help=(
            "Comma-separated vendor identifiers. Allowed values: "
            f"{_ALLOWED_SOURCES_STR} (default: {_DEFAULT_SOURCES_STR}). "
            "'synthetic' generates demo standing data and must be "
            "requested explicitly. Aliases: --source (singular)."
        ),
    )


def _parse_date(raw: str) -> date:
    try:
        return date.fromisoformat(raw)
    except ValueError as exc:
        msg = f"Invalid date '{raw}'. Expected YYYY-MM-DD."
        raise argparse.ArgumentTypeError(msg) from exc


def _parse_sources(raw: str) -> set[str]:
    parsed = {canonical_source_name(item) for item in raw.split(",") if item.strip()}
    if not parsed:
        msg = "At least one source must be provided via --source / --sources."
        raise RuntimeError(msg)
    unknown = parsed.difference(ALL_SOURCES)
    if unknown:
        msg = f"Unsupported source(s): {', '.join(sorted(unknown))}"
        raise RuntimeError(msg)
    return parsed


def _as_of_or_today(value: date | None) -> date:
    return value if value is not None else datetime.now(UTC).date()


def _window_start(args: argparse.Namespace, as_of: date) -> date | None:
    """Resolve the ingest window start.

    An explicit ``--start-date`` always wins. Otherwise the earliest of
    ``as_of - --lookback-days`` and (with ``--since-month-start``) the first
    of ``as_of``'s month; with neither, ``None`` → a one-day window
    (``ingest_quotes`` defaults start to ``as_of``).
    """

    if args.start_date is not None:
        return args.start_date  # type: ignore[no-any-return]
    candidates: list[date] = []
    lookback = getattr(args, "lookback_days", None)
    if lookback is not None:
        candidates.append(as_of - timedelta(days=lookback))
    if getattr(args, "since_month_start", False):
        candidates.append(as_of.replace(day=1))
    return min(candidates) if candidates else None


async def _dispatch(
    args: argparse.Namespace,
    engine: AsyncEngine,
    settings: MdIngesterSettings,
) -> dict[str, object]:
    if args.command in {"ingest", "backfill"}:
        as_of = _as_of_or_today(args.as_of)
        start = _window_start(args, as_of)
        result = await ingest_quotes(
            engine=engine,
            as_of=as_of,
            start_date=start,
            sources=_parse_sources(args.sources),
            index_close_files=_parse_files(getattr(args, "files", None)),
            include_restricted=_include_restricted(args),
        )
        return {
            "command": args.command,
            "as_of": as_of.isoformat(),
            "start_date": start.isoformat() if start else as_of.isoformat(),
            "best_effort": bool(args.best_effort),
            **result.as_dict(),
        }

    if args.command == "option-eod":
        loaded = await load_option_eod_file(
            engine=engine,
            path=args.file,
            order_ref=args.order_ref,
            allow_multi_day=args.allow_multi_day,
            dry_run=args.dry_run,
        )
        return {"command": "option-eod", **asdict(loaded)}

    if args.command == "roll-curve-dates":
        owner_uid = (
            args.owner_uid or os.environ.get("QUANTRA_ROLL_OWNER_UID") or DEFAULT_ROLL_OWNER_UID
        )
        app_engine = build_app_rw_engine(settings=settings)
        try:
            rolled = await roll_curve_dates(
                app_engine=app_engine,
                md_engine=engine,
                owner_uid=owner_uid,
            )
            examples = None
            if not args.no_examples:
                examples = await roll_seed_examples(
                    app_engine=app_engine,
                    md_engine=engine,
                    owner_uid=owner_uid,
                    target_date=(
                        date.fromisoformat(args.examples_date) if args.examples_date else None
                    ),
                )
        finally:
            await app_engine.dispose()
        return {
            "command": "roll-curve-dates",
            "owner_uid": owner_uid,
            "rolled": [r.as_dict() for r in rolled],
            "examples": examples.as_dict() if examples is not None else None,
        }

    if args.command == "build-snapshot":
        as_of = _as_of_or_today(args.as_of)
        snap = await build_snapshot(
            engine=engine,
            as_of=as_of,
            snapshot_name=args.snapshot_name,
        )
        return {"command": "build-snapshot", **_snapshot_to_dict(snap)}

    msg = f"Unknown command: {args.command!r}"
    raise RuntimeError(msg)


def _snapshot_to_dict(snap: SnapshotBuildResult) -> dict[str, object]:
    """Render a snapshot result for JSON output.

    ``asdict`` would emit a ``UUID`` and a ``datetime`` which json.dumps
    cannot serialise; we coerce here so the CLI's printed payload stays
    cleanly stringifiable.
    """

    return {
        "snapshot_id": str(snap.snapshot_id),
        "name": snap.name,
        "as_of": snap.as_of.isoformat(),
        "quotes_written": snap.quotes_written,
        "quotes_changed": snap.quotes_changed,
        "version_etag_before": snap.version_etag_before,
        "version_etag_after": snap.version_etag_after,
    }


async def _main_async(argv: Sequence[str] | None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)

    settings: MdIngesterSettings = get_md_ingester_settings()
    configure_logging(settings)

    engine = build_engine(settings=settings)
    try:
        result = await _dispatch(args, engine, settings)
    finally:
        await engine.dispose()

    print(json.dumps(result, indent=2, sort_keys=True))
    return _exit_code(result)


EXIT_INCOMPLETE: Final[int] = 2


def _exit_code(result: dict[str, object]) -> int:
    """0 when complete; 2 when a source failed or a series had no row.

    Every problem is printed on its own line on stderr. ``--best-effort``
    keeps the lines and turns the status into 0.
    """

    sources = result.get("sources")
    if not isinstance(sources, dict) or result.get("ok", True):
        return 0
    best_effort = bool(result.get("best_effort"))
    suffix = " (best effort: continuing)" if best_effort else ""
    for name, info in sorted(sources.items()):
        if not isinstance(info, dict) or info.get("status") in {"success", "skipped"}:
            continue
        missing = info.get("missing") or []
        errors = info.get("errors") or []
        first_error = errors[0].get("error") if errors and isinstance(errors[0], dict) else None
        detail = f"; first error: {first_error}" if first_error else ""
        print(
            f"md-ingester: source {name} {info.get('status')}: {info.get('rows', 0)} rows, "
            f"{len(missing)} configured series without a row in the window{detail}{suffix}",
            file=sys.stderr,
        )
    return 0 if best_effort else EXIT_INCOMPLETE


def main(argv: Sequence[str] | None = None) -> int:
    return asyncio.run(_main_async(argv))


__all__ = ["build_parser", "main"]


# Keep the module importable for direct calls but also runnable.
if __name__ == "__main__":  # pragma: no cover - exercised by __main__.py
    sys.exit(main())
