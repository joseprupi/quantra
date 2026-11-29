"""Queue the end-of-day valuation of every book flagged ``eod`` through the API.

Run after the end-of-day snapshot (compose: the ``valuation-eod`` one-shot
after ``snapshot-eod``; the ofelia job ``valuation-eod`` every evening at
22:00 UTC, after ``snapshot-eod`` at 21:45; by hand
``docker compose run --rm valuation-eod``). A runner process (compose service
``runner``) executes the runs.

What it does:

1. The snapshot: ``--snapshot-id`` if given, else the live ``auto_eod``
   snapshot of ``--as-of`` (default: the most recent one). None → nothing to do.
2. Every live book with ``eod: true``.
3. For each, ``POST /v1/runs {book_id, market_snapshot_id}`` unless the book
   already has a run on that snapshot that is queued, running or done
   (idempotent; a failed or cancelled run is queued again).

``--wait`` polls until the queued runs finish and prints their counts. Exit
code 0 on success, 1 on any failure (a run that ends ``failed`` with
``--wait``). Auth as ``build_eod_snapshot.py``: ``QUANTRA_SEED_API_KEY`` ->
``X-API-Key``, otherwise the ``DEV_AUTH_BYPASS`` user. ``QUANTRA_ORCH_URL``
(default ``http://localhost:8080``).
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
_KEEP = ("queued", "running", "done")
_FINISHED = ("done", "failed", "cancelled")


def _parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--as-of", type=date.fromisoformat, default=None)
    parser.add_argument("--snapshot-id", default=None)
    parser.add_argument("--wait", action="store_true", help="wait for the runs to finish")
    return parser.parse_args(argv)


async def _snapshot(
    client: httpx.AsyncClient, as_of: date | None, snapshot_id: str | None
) -> dict[str, Any] | None:
    if snapshot_id:
        resp = await client.get(f"/v1/market-snapshots/{snapshot_id}")
        resp.raise_for_status()
        return dict(resp.json())
    params: dict[str, Any] = {"source": SOURCE, "status": "frozen", "limit": 200}
    if as_of is not None:
        params["as_of"] = as_of.isoformat()
    resp = await client.get("/v1/market-snapshots", params=params)
    resp.raise_for_status()
    items = resp.json().get("items") or []
    # The latest date; on a date rebuilt by the snapshot job (``EOD <date> #2``)
    # the newest snapshot.
    return (
        dict(max(items, key=lambda s: (str(s["as_of"]), str(s.get("created_at") or ""))))
        if items
        else None
    )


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


async def _existing(
    client: httpx.AsyncClient, book_id: str, snapshot_id: str
) -> dict[str, Any] | None:
    resp = await client.get(
        "/v1/runs", params={"book_id": book_id, "market_snapshot_id": snapshot_id, "limit": 50}
    )
    resp.raise_for_status()
    for run in resp.json().get("items") or []:
        if run.get("status") in _KEEP and not run.get("source_run_id"):
            return dict(run)
    return None


async def value(client: httpx.AsyncClient, args: argparse.Namespace) -> int:
    snap = await _snapshot(client, args.as_of, args.snapshot_id)
    if snap is None:
        print("No end-of-day snapshot: nothing to value.")
        return 0
    books = await _eod_books(client)
    if not books:
        print(f"No book is flagged eod; nothing to value on {snap['name']}.")
        return 0
    queued: list[str] = []
    for book in books:
        existing = await _existing(client, str(book["id"]), str(snap["id"]))
        if existing is not None:
            print(
                f"{book['name']}: run {existing['id']} on {snap['name']} is {existing['status']}."
            )
            continue
        resp = await client.post(
            "/v1/runs", json={"book_id": book["id"], "market_snapshot_id": snap["id"]}
        )
        if resp.status_code != httpx.codes.ACCEPTED:
            print(
                f"{book['name']}: cannot queue ({resp.status_code}): {resp.text}", file=sys.stderr
            )
            return 1
        run = resp.json()
        queued.append(str(run["id"]))
        print(
            f"{book['name']}: queued run {run['id']} on {snap['name']} "
            f"({run['progress']['total']} positions)."
        )
    if not args.wait:
        return 0
    failed = 0
    for run_id in queued:
        while True:
            resp = await client.get(f"/v1/runs/{run_id}")
            resp.raise_for_status()
            run = resp.json()
            if run["status"] in _FINISHED:
                break
            await asyncio.sleep(2.0)
        failed += run["status"] == "failed"
        print(f"run {run_id}: {run['status']} {run['progress']}")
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
        return await value(client, args)


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
