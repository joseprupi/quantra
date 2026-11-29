"""Entry point for ``python -m quantra_orchestrator``.

``python -m quantra_orchestrator`` (or ``... serve``) binds uvicorn to
``0.0.0.0:<ORCHESTRATOR_PORT>`` (default ``8080``) and serves the API; the
container image uses the same entry point.

``python -m quantra_orchestrator prune [--dry-run]`` applies the retention
settings once and exits (schedule it daily):

* pricing traces older than ``TRACE_RETENTION_DAYS`` (default 30) are
  deleted (``POSTGRES_DSN_APP_RW``);
* with ``DELETED_RETENTION_DAYS`` set, entities soft-deleted longer ago are
  deleted permanently (their audit-trail versions stay);
* with ``PRICING_HISTORY_RETENTION_DAYS`` set, older pricing-history rows
  are deleted through ``POSTGRES_DSN_ADMIN`` (the application role is not
  allowed to delete history).
"""

from __future__ import annotations

import argparse
import asyncio
import sys
from collections.abc import Sequence

import structlog
import uvicorn
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncEngine, create_async_engine

from quantra_common.logging import configure_logging
from quantra_orchestrator.app import create_app
from quantra_orchestrator.data.specs import NAMED_ENTITY_SPECS
from quantra_orchestrator.settings import OrchestratorSettings, get_orchestrator_settings

_log = structlog.get_logger(__name__)


def serve(settings: OrchestratorSettings) -> None:
    app = create_app(settings)
    uvicorn.run(
        app,
        host="0.0.0.0",  # noqa: S104 — bind interface chosen by the deploy environment
        port=settings.orchestrator_port,
        log_config=None,
    )


async def _delete(engine: AsyncEngine, sql: str, days: int, *, dry_run: bool) -> int:
    statement = sql if not dry_run else sql.replace("DELETE FROM", "SELECT 1 FROM", 1)
    async with engine.begin() as conn:
        result = await conn.execute(text(statement), {"days": days})
        return len(result.fetchall()) if dry_run else int(result.rowcount or 0)


async def prune(settings: OrchestratorSettings, *, dry_run: bool) -> dict[str, int]:
    """Apply the retention settings once; return the row counts per table."""

    counts: dict[str, int] = {}
    rw = create_async_engine(settings.require_postgres_dsn_app_rw())
    try:
        counts["pricing_traces"] = await _delete(
            rw,
            "DELETE FROM app.pricing_traces WHERE ts < now() - make_interval(days => :days)",
            settings.trace_retention_days,
            dry_run=dry_run,
        )
        if settings.deleted_retention_days is not None:
            for spec in NAMED_ENTITY_SPECS:
                try:
                    counts[spec.table] = await _delete(
                        rw,
                        f"DELETE FROM app.{spec.table} "  # noqa: S608 -- static spec table
                        "WHERE deleted_at IS NOT NULL "
                        "AND deleted_at < now() - make_interval(days => :days)",
                        settings.deleted_retention_days,
                        dry_run=dry_run,
                    )
                except IntegrityError:
                    # A live row still references one of them (an option
                    # sheet's curve); leave the table for the next run.
                    _log.warning("orchestrator.prune.skipped_referenced", table=spec.table)
                    counts[spec.table] = 0
    finally:
        await rw.dispose()
    if settings.pricing_history_retention_days is not None:
        admin = create_async_engine(settings.require_postgres_dsn_admin())
        try:
            counts["pricing_history"] = await _delete(
                admin,
                "DELETE FROM app.pricing_history "
                "WHERE created_at < now() - make_interval(days => :days)",
                settings.pricing_history_retention_days,
                dry_run=dry_run,
            )
        finally:
            await admin.dispose()
    return counts


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="python -m quantra_orchestrator")
    sub = parser.add_subparsers(dest="command")
    sub.add_parser("serve", help="serve the API (the default)")
    prune_parser = sub.add_parser("prune", help="apply the retention settings once")
    prune_parser.add_argument(
        "--dry-run", action="store_true", help="count the rows that would be deleted"
    )
    args = parser.parse_args(argv)
    settings = get_orchestrator_settings()
    if args.command == "prune":
        configure_logging(settings)
        counts = asyncio.run(prune(settings, dry_run=args.dry_run))
        _log.info("orchestrator.prune", dry_run=args.dry_run, **counts)
        for table, count in counts.items():
            verb = "would delete" if args.dry_run else "deleted"
            sys.stdout.write(f"{table}: {verb} {count} row(s)\n")
        return 0
    serve(settings)
    return 0


if __name__ == "__main__":
    sys.exit(main())
