"""Queue the end-of-day P&L report of every book flagged ``eod`` through the API.

Run after the end-of-day valuation (compose: the ``pnl-eod`` one-shot after
``valuation-eod``; the ofelia job ``pnl-eod`` every evening at 22:15 UTC,
after ``valuation-eod`` at 22:00; by hand ``docker compose run --rm pnl-eod``).
A runner process (compose service ``runner``) computes the reports; a report
waits for its two runs, so it can be queued while the runs still price.

What it does:

1. The two end-of-day snapshots: the live ``auto_eod`` snapshot of
   ``--as-of`` (default: the most recent one) is B, the one before it is A.
   Fewer than two → nothing to do.
2. Every live book with ``eod: true``, and its valuation run on each snapshot
   (queued, running or done; not a rerun of a subset). A book missing either
   run is skipped with a line (``valuation-eod`` queues them).
3. ``POST /v1/pnl-reports {book_id, run_a_id, run_b_id}`` unless the book
   already has a report on those two runs that is not ``failed``
   (idempotent).

``--wait`` polls until the queued reports finish and prints their totals.
Exit code 0 on success, 1 on any failure. Auth as ``value_eod_books.py``:
``QUANTRA_SEED_API_KEY`` -> ``X-API-Key``, otherwise the ``DEV_AUTH_BYPASS``
user. ``QUANTRA_ORCH_URL`` (default ``http://localhost:8080``).
"""

from __future__ import annotations

import argparse
import asyncio
import os
import sys
from datetime import date
from typing import Any

import httpx

SOURCE = "auto_eod"
_USABLE = ("queued", "running", "done")
_FINISHED = ("done", "failed")


def _parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--as-of", type=date.fromisoformat, default=None, help="B's date")
    parser.add_argument("--wait", action="store_true", help="wait for the reports to finish")
    return parser.parse_args(argv)


async def _snapshots(client: httpx.AsyncClient, as_of: date | None) -> list[dict[str, Any]]:
    """``[A, B]``: the end-of-day snapshot of ``as_of`` (or the latest) and the one before."""

    items: list[dict[str, Any]] = []
    offset = 0
    while True:
        resp = await client.get(
            "/v1/market-snapshots",
            params={"source": SOURCE, "status": "frozen", "limit": 200, "offset": offset},
        )
        resp.raise_for_status()
        page = resp.json()
        items.extend(page.get("items") or [])
        if not page.get("page", {}).get("has_more"):
            break
        offset += 200
    # One per date: the newest (a date the snapshot job rebuilt has "EOD <date> #2").
    by_date: dict[str, dict[str, Any]] = {}
    for snap in sorted(items, key=lambda s: str(s.get("created_at") or "")):
        by_date[str(snap["as_of"])] = snap
    dates = sorted(by_date)
    if as_of is not None:
        dates = [d for d in dates if d <= as_of.isoformat()]
        if not dates or dates[-1] != as_of.isoformat():
            return []
    if len(dates) < 2:  # noqa: PLR2004 -- A and B
        return []
    return [by_date[dates[-2]], by_date[dates[-1]]]


async def _eod_books(client: httpx.AsyncClient) -> list[dict[str, Any]]:
    books: list[dict[str, Any]] = []
    offset = 0
    while True:
        resp = await client.get("/v1/books", params={"limit": 1000, "offset": offset})
        resp.raise_for_status()
        page = resp.json()
        books.extend(b for b in page.get("items") or [] if b.get("eod"))
        if not page.get("page", {}).get("has_more"):
            return books
        offset += 1000


async def _run(client: httpx.AsyncClient, book_id: str, snapshot_id: str) -> dict[str, Any] | None:
    resp = await client.get(
        "/v1/runs", params={"book_id": book_id, "market_snapshot_id": snapshot_id, "limit": 50}
    )
    resp.raise_for_status()
    for run in resp.json().get("items") or []:
        if run.get("status") in _USABLE and not run.get("source_run_id"):
            return dict(run)
    return None


async def _existing(
    client: httpx.AsyncClient, book_id: str, run_a: str, run_b: str
) -> dict[str, Any] | None:
    resp = await client.get(
        "/v1/pnl-reports", params={"book_id": book_id, "run_id": run_b, "limit": 50}
    )
    resp.raise_for_status()
    for report in resp.json().get("items") or []:
        if (
            report.get("run_a_id") == run_a
            and report.get("run_b_id") == run_b
            and report.get("status") != "failed"
        ):
            return dict(report)
    return None


async def report(client: httpx.AsyncClient, args: argparse.Namespace) -> int:
    snaps = await _snapshots(client, args.as_of)
    if not snaps:
        print("Fewer than two end-of-day snapshots: no P&L to report.")
        return 0
    snap_a, snap_b = snaps
    books = await _eod_books(client)
    if not books:
        print(f"No book is flagged eod; no P&L {snap_a['as_of']} -> {snap_b['as_of']}.")
        return 0
    queued: list[str] = []
    for book in books:
        run_a = await _run(client, str(book["id"]), str(snap_a["id"]))
        run_b = await _run(client, str(book["id"]), str(snap_b["id"]))
        if run_a is None or run_b is None:
            missing = snap_a["name"] if run_a is None else snap_b["name"]
            print(f"{book['name']}: no valuation run on {missing}; skipped.")
            continue
        existing = await _existing(client, str(book["id"]), str(run_a["id"]), str(run_b["id"]))
        if existing is not None:
            print(f"{book['name']}: report {existing['id']} is {existing['status']}.")
            continue
        resp = await client.post(
            "/v1/pnl-reports",
            json={"book_id": book["id"], "run_a_id": run_a["id"], "run_b_id": run_b["id"]},
        )
        if resp.status_code != httpx.codes.ACCEPTED:
            print(
                f"{book['name']}: cannot queue ({resp.status_code}): {resp.text}", file=sys.stderr
            )
            return 1
        created = resp.json()
        queued.append(str(created["id"]))
        print(
            f"{book['name']}: queued P&L report {created['id']} "
            f"{snap_a['as_of']} -> {snap_b['as_of']}."
        )
    if not args.wait:
        return 0
    failed = 0
    for report_id in queued:
        while True:
            resp = await client.get(f"/v1/pnl-reports/{report_id}")
            resp.raise_for_status()
            done = resp.json()
            if done["status"] in _FINISHED:
                break
            await asyncio.sleep(2.0)
        failed += done["status"] == "failed"
        totals = done.get("totals") or {}
        print(
            f"report {report_id}: {done['status']} P&L {totals.get('pnl')} "
            f"{done.get('reporting_currency')} {done.get('counts')}"
        )
    return 1 if failed else 0


async def main(argv: list[str] | None = None) -> int:
    args = _parse_args(argv)
    base_url = os.environ.get("QUANTRA_ORCH_URL", "http://localhost:8080")
    headers: dict[str, str] = {}
    api_key = os.environ.get("QUANTRA_SEED_API_KEY")
    if api_key:
        headers["X-API-Key"] = api_key
    async with httpx.AsyncClient(base_url=base_url, headers=headers, timeout=300.0) as client:
        prov = await client.post("/auth/provision")
        prov.raise_for_status()
        return await report(client, args)


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
