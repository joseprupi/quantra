"""Build the end-of-day market snapshot (``source=auto_eod``) through the API.

Run after the daily ingests and the date roll (compose: the ``snapshot-eod``
one-shot after ``roll-dates``; the ofelia job ``snapshot-eod`` every evening
after ``md-roll-curve-dates``; by hand ``docker compose run --rm snapshot-eod``).

What it does:

1. ``as_of`` = ``--as-of`` if given, else the default pricing date
   (``GET /v1/market-data/default-as-of``: the date the seeded examples and
   the rolled curves are at, the portal's default As-Of); none → nothing to do.
2. If a live ``auto_eod`` snapshot already exists for that date, check that
   its newest one still covers every market object the positions of the books
   flagged ``eod`` read (``GET /v1/market-snapshots/{id}/coverage``). It does:
   stop (idempotent). It does not (objects created after it was built, e.g.
   books seeded after the first boot snapshot): build ``EOD <as_of> #2``
   (``#3``...), listing what was missing.
3. ``POST /v1/market-snapshots`` ``{name: "EOD <as_of>", as_of, scope: "all",
   source: "auto_eod"}``: every live market object at its current version,
   the quotes they link to frozen at ``as_of``.

Exit code 0 when the snapshot exists afterwards (created or already there),
1 on any other failure. Auth as ``seed_reference_entities.py``:
``QUANTRA_SEED_API_KEY`` -> ``X-API-Key``; otherwise the ``DEV_AUTH_BYPASS``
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


def _parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument(
        "--as-of",
        type=date.fromisoformat,
        default=None,
        help="Snapshot date (default: the latest ingested business day).",
    )
    parser.add_argument("--name", default=None, help='Snapshot name (default: "EOD <as_of>").')
    return parser.parse_args(argv)


async def _latest_date(client: httpx.AsyncClient) -> date | None:
    """The default pricing date (``/v1/market-data/default-as-of``).

    Not ``latest-date`` without a filter: that is the freshest day of any series
    (synthetic and FX fixings are dated today), a date the rolled curves and
    the examples need not be at.
    """

    resp = await client.get("/v1/market-data/default-as-of")
    resp.raise_for_status()
    raw = resp.json().get("as_of")
    return date.fromisoformat(raw) if raw else None


async def _all_existing(client: httpx.AsyncClient, as_of: date) -> list[dict[str, Any]]:
    """The live end-of-day snapshots of ``as_of``, newest first."""

    resp = await client.get(
        "/v1/market-snapshots",
        params={"source": SOURCE, "as_of": as_of.isoformat(), "limit": 200},
    )
    resp.raise_for_status()
    items = list(resp.json().get("items") or [])
    return sorted(items, key=lambda s: str(s.get("created_at") or ""), reverse=True)


async def _existing(client: httpx.AsyncClient, as_of: date) -> dict[str, Any] | None:
    items = await _all_existing(client, as_of)
    return items[0] if items else None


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


async def _uncovered(client: httpx.AsyncClient, snapshot_id: str) -> list[str]:
    """One line per eod book the snapshot does not fully cover (empty: it covers them all)."""

    lines: list[str] = []
    for book in await _eod_books(client):
        resp = await client.get(
            f"/v1/market-snapshots/{snapshot_id}/coverage", params={"book_id": book["id"]}
        )
        resp.raise_for_status()
        cov = resp.json()
        if not cov.get("complete"):
            missing = ", ".join(
                f"{m['kind']} '{m.get('name')}'" for m in (cov.get("missing_items") or [])[:5]
            )
            lines.append(
                f"{book['name']}: {cov['positions'] - cov['covered']} of {cov['positions']} "
                f"positions read objects it does not hold ({missing})"
            )
    return lines


async def build(client: httpx.AsyncClient, as_of: date | None, name: str | None) -> int:
    day = as_of or await _latest_date(client)
    if day is None:
        print("No market data ingested yet: no end-of-day snapshot to build.")
        return 0
    existing = await _all_existing(client, day)
    default_name = f"EOD {day.isoformat()}"
    if existing:
        latest = existing[0]
        uncovered = await _uncovered(client, str(latest["id"]))
        if not uncovered:
            print(f"End-of-day snapshot for {day} exists: {latest['name']} ({latest['id']}).")
            return 0
        print(f"End-of-day snapshot {latest['name']} ({latest['id']}) no longer covers:")
        for line in uncovered:
            print(f"  {line}")
        taken = {str(s["name"]) for s in existing}
        n = 2
        while f"{default_name} #{n}" in taken:
            n += 1
        default_name = f"{default_name} #{n}"
    body = {
        "name": name or default_name,
        "as_of": day.isoformat(),
        "scope": "all",
        "source": SOURCE,
    }
    resp = await client.post(
        "/v1/market-snapshots",
        json=body,
        headers={"X-Change-Reason": "end-of-day snapshot"},
    )
    if resp.status_code == httpx.codes.CONFLICT:
        # Raced with another run (or the name is taken): fine if the date has one now.
        existing = await _existing(client, day)
        if existing is not None:
            print(f"End-of-day snapshot for {day} exists: {existing['name']} ({existing['id']}).")
            return 0
        print(f"Cannot create the end-of-day snapshot: {resp.text}", file=sys.stderr)
        return 1
    if resp.status_code != httpx.codes.CREATED:
        print(
            f"Cannot create the end-of-day snapshot ({resp.status_code}): {resp.text}",
            file=sys.stderr,
        )
        return 1
    snap = resp.json()
    print(
        f"Created {snap['name']} ({snap['id']}): {snap['item_count']} objects, "
        f"{snap['quote_count']} quotes, {len(snap.get('unresolved_quotes') or [])} unresolved."
    )
    return 0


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
        return await build(client, args.as_of, args.name)


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
