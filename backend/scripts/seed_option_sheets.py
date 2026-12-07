"""Seed the licence-free option sheets as ``app.option_sheets`` entities (0.7.4).

Sheets reference their curves (``discount_curve_id``) like every other object
in the portal, so this script seeds curves and sheets together:

1. **Published sheets** — "Andreasen-Huge 2010 (published)" and "DAX 2002,
   Sepp (published)" are posted from the bundled files
   (``POST /v1/option-sheets``), each linked to the curve its paper discounts
   with, seeded first as a value curve (``POST /v1/curves``):
   "Andreasen-Huge 2010 flat 0%" (USD, 2010-03-01) and "DAX 2002 zero curve
   (Sepp)" (EUR, 2002-11-05, the 8 published zero rates).
2. **Synthetic sheets** — "Index A (SPX-like), calm", "Index A (SPX-like),
   stressed", "Index B (NDX-like)", "Index C (RUT-like)", "Index A with
   defects" are GENERATED (``POST /v1/option-sheets/generate``, the bundled
   recipes / seeds) on a dated copy of this deployment's seeded USD curve
   "USD Treasury (public, daily)" (``seed_reference_entities.py``), named
   "USD Treasury <date> (option sheets)". The daily curve moves to the latest
   business day every night; the dated copy keeps the sheet's date, so the
   sheet and its curve stay consistent (a curve dated after a sheet cannot
   be used with it). The copy references the same market-data quotes, which
   stay available at that date.

   A synthetic sheet seeded by an earlier version, still linked to the daily
   curve while dated before it, is relinked to a dated copy at its own date
   (``PATCH /v1/option-sheets/{id}``).

Idempotent by name: an existing (live) curve or sheet is skipped, never
replaced. To re-create a sheet (e.g. the 0.7.3 synthetic ones, which have no
curve), delete it (``DELETE /v1/option-sheets/{id}``) and run this again.

A synthetic sheet that cannot be generated (no USD curve, its quotes not yet
ingested at its reference date, no QuantLib in the image) is reported as a
WARNING and skipped; the exit code stays 0 so the published sheets and the
rest of the boot are unaffected. Run the script again once the cause is fixed.

Run AFTER the USD curve's reference date is current (compose: the
``seed-option-sheets`` one-shot waits for ``roll-dates``).

Auth / ownership as ``seed_reference_entities.py``: ``QUANTRA_SEED_API_KEY`` →
``X-API-Key``; otherwise the orchestrator's ``DEV_AUTH_BYPASS`` user.

Usage::

    uv run python scripts/seed_option_sheets.py
    QUANTRA_ORCH_URL=http://localhost:8080 uv run python scripts/seed_option_sheets.py
"""

from __future__ import annotations

import asyncio
import os
import sys
from dataclasses import dataclass, field
from http import HTTPStatus
from typing import Any

import httpx

from quantra_orchestrator.sheets.bundled import (
    PUBLISHED_CURVE_NAMES,
    SEED_USD_CURVE_NAME,
    find_entry,
    generate_payload,
    published_ids,
    seed_curves,
    seed_payload,
    synthetic_ids,
)

PAGE: int = 200
REASON: dict[str, str] = {"X-Change-Reason": "seeded (seed_option_sheets.py)"}

#: Keys of a curve's ``body`` that mark it for the nightly roll; a dated copy
#: must not carry them.
_ROLL_MARKER_KEYS: tuple[str, ...] = ("local_id", "seed_example")


def dated_curve_name(as_of: str) -> str:
    """Name of the dated copy of the USD curve that sheets dated ``as_of`` use."""

    return f"USD Treasury {as_of} (option sheets)"


def dated_curve_body(source: dict[str, Any], as_of: str) -> dict[str, Any]:
    """``POST /v1/curves`` body: ``source`` frozen at ``as_of``, without roll markers."""

    body = {k: v for k, v in dict(source.get("body") or {}).items() if k not in _ROLL_MARKER_KEYS}
    body["description"] = (
        f"Copy of {source.get('name')!r} fixed at {as_of}, the date of the synthetic "
        "option sheets generated on it. Its pillars reference the same market-data "
        "quotes, resolved at this date. It is not moved by the nightly date roll."
    )
    return {
        "name": dated_curve_name(as_of),
        "currency": source.get("currency"),
        "day_counter": source.get("day_counter"),
        "reference_date": as_of,
        "points": source.get("points") or [],
        "body": body,
    }


#: The index reference each rate-helper kind must carry to be priced.
_HELPER_INDEX_FIELD: dict[str, str] = {
    "SwapHelper": "float_index",
    "OISHelper": "overnight_index",
    "DatedOISHelper": "overnight_index",
}


def lacks_index_reference(points: list[Any]) -> bool:
    """True when a rate helper of ``points`` names no index (refused by pricing)."""

    for raw in points:
        if not isinstance(raw, dict):
            continue
        inner = raw.get("point") if isinstance(raw.get("point"), dict) else raw
        field = _HELPER_INDEX_FIELD.get(str(raw.get("point_type")))
        if field is not None and not inner.get(field):
            return True
    return False


def _quote_id(raw: object) -> str | None:
    if not isinstance(raw, dict):
        return None
    inner = raw.get("point")
    value = (inner if isinstance(inner, dict) else raw).get("quote_id")
    return value if isinstance(value, str) else None


@dataclass
class Report:
    created: list[str] = field(default_factory=list)
    skipped: list[str] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)


async def list_items(client: httpx.AsyncClient, path: str) -> list[dict[str, Any]]:
    items: list[dict[str, Any]] = []
    offset = 0
    while True:
        resp = await client.get(path, params={"limit": PAGE, "offset": offset})
        resp.raise_for_status()
        body: dict[str, Any] = resp.json()
        items.extend(body["items"])
        if not body["page"]["has_more"]:
            return items
        offset += PAGE


async def ensure_curves(client: httpx.AsyncClient, report: Report) -> dict[str, str]:
    """name -> id of every live curve, after creating the published sheets' curves."""

    by_name = {str(c["name"]): str(c["id"]) for c in await list_items(client, "/v1/curves")}
    for body in seed_curves():
        name = str(body["name"])
        if name in by_name:
            report.skipped.append(f"curve:{name}")
            continue
        resp = await client.post("/v1/curves", json=body, headers=REASON)
        if resp.status_code != HTTPStatus.CREATED:
            msg = f"curve {name}: POST /v1/curves -> {resp.status_code}: {resp.text[:300]}"
            raise RuntimeError(msg)
        by_name[name] = str(resp.json()["id"])
        report.created.append(f"curve:{name}")
    return by_name


async def ensure_dated_curve(
    client: httpx.AsyncClient,
    report: Report,
    curves: dict[str, str],
    source_id: str,
    as_of: str,
) -> str:
    """Id of the copy of curve ``source_id`` dated ``as_of`` (created when absent)."""

    name = dated_curve_name(as_of)
    if name in curves:
        return curves[name]
    resp = await client.get(f"/v1/curves/{source_id}")
    resp.raise_for_status()
    created = await client.post(
        "/v1/curves", json=dated_curve_body(resp.json(), as_of), headers=REASON
    )
    if created.status_code != HTTPStatus.CREATED:
        msg = f"curve {name}: POST /v1/curves -> {created.status_code}: {created.text[:300]}"
        raise RuntimeError(msg)
    curves[name] = str(created.json()["id"])
    report.created.append(f"curve:{name}")
    return curves[name]


async def upgrade_dated_curves(client: httpx.AsyncClient, report: Report, source_id: str) -> None:
    """Restate dated copies made by an earlier version whose helpers no longer price.

    Earlier versions copied the USD curve while its swap helpers named no
    float index; pricing refuses such a helper now, so the sheets linked to
    the copy could not be used. The copy takes the current USD curve's points
    (explicit conventions); its date stays. Pillars whose quote the old copy
    did not use are left out: their series may not reach back to its date.
    """

    source = await client.get(f"/v1/curves/{source_id}")
    source.raise_for_status()
    points = source.json().get("points") or []
    if lacks_index_reference(points):
        return
    for curve in await list_items(client, "/v1/curves"):
        name = str(curve.get("name"))
        if not (name.startswith("USD Treasury ") and name.endswith(" (option sheets)")):
            continue
        old_points = list(curve.get("points") or [])
        if not lacks_index_reference(old_points):
            continue
        as_of = str(curve.get("reference_date"))
        used = {_quote_id(p) for p in old_points} - {None}
        kept = [p for p in points if _quote_id(p) in used]
        resp = await client.patch(
            f"/v1/curves/{curve['id']}",
            json={"points": kept, "body": dated_curve_body(source.json(), as_of)["body"]},
            headers=REASON,
        )
        if resp.status_code != HTTPStatus.OK:
            report.warnings.append(
                f"{name}: not restated, PATCH -> {resp.status_code}: {resp.text[:300]}"
            )
            continue
        report.created.append(f"restated {name} with explicit helper conventions")


async def relink_rolled_sheets(
    client: httpx.AsyncClient,
    report: Report,
    curves: dict[str, str],
    sheets: list[dict[str, Any]],
    usd_curve: str,
    *,
    usd_reference_date: str,
) -> None:
    """Point synthetic sheets still linked to the daily curve at a curve of their date."""

    synthetic_names = {
        str(entry["name"]) for sid in synthetic_ids() if (entry := find_entry(sid)) is not None
    }
    for sheet in sheets:
        as_of = str(sheet.get("as_of_date"))
        if (
            str(sheet.get("name")) not in synthetic_names
            or str(sheet.get("discount_curve_id")) != usd_curve
            or as_of == usd_reference_date
        ):
            continue
        dated = await ensure_dated_curve(client, report, curves, usd_curve, as_of)
        resp = await client.patch(
            f"/v1/option-sheets/{sheet['id']}",
            json={"discount_curve_id": dated},
            headers=REASON,
        )
        if resp.status_code != HTTPStatus.OK:
            report.warnings.append(
                f"{sheet['name']}: not relinked, PATCH -> {resp.status_code}: {resp.text[:300]}"
            )
            continue
        report.created.append(f"relinked {sheet['name']} to {dated_curve_name(as_of)}")


async def seed(client: httpx.AsyncClient) -> Report:
    report = Report()
    curves = await ensure_curves(client, report)
    sheets = await list_items(client, "/v1/option-sheets")
    have = {str(s["name"]) for s in sheets}

    for sheet_id in published_ids():
        payload = seed_payload(sheet_id, discount_curve_id=curves[PUBLISHED_CURVE_NAMES[sheet_id]])
        name = str(payload["name"])
        if name in have:
            report.skipped.append(name)
            continue
        resp = await client.post("/v1/option-sheets", json=payload, headers=REASON)
        if resp.status_code == HTTPStatus.CONFLICT:
            report.skipped.append(name)
            continue
        if resp.status_code != HTTPStatus.CREATED:
            msg = f"{name}: POST /v1/option-sheets -> {resp.status_code}: {resp.text[:300]}"
            raise RuntimeError(msg)
        report.created.append(name)

    usd_curve = curves.get(SEED_USD_CURVE_NAME)
    dated_curve: str | None = None
    if usd_curve is not None:
        usd = await client.get(f"/v1/curves/{usd_curve}")
        usd.raise_for_status()
        usd_reference_date = str(usd.json()["reference_date"])
        await upgrade_dated_curves(client, report, usd_curve)
        await relink_rolled_sheets(
            client, report, curves, sheets, usd_curve, usd_reference_date=usd_reference_date
        )
    for sheet_id in synthetic_ids():
        entry = find_entry(sheet_id)
        name = str(entry["name"]) if entry else sheet_id
        if name in have:
            report.skipped.append(name)
            continue
        if usd_curve is None:
            report.warnings.append(
                f"{name}: not generated, no curve named {SEED_USD_CURVE_NAME!r} "
                "(run seed_reference_entities.py first)"
            )
            continue
        if dated_curve is None:
            dated_curve = await ensure_dated_curve(
                client, report, curves, usd_curve, usd_reference_date
            )
        resp = await client.post(
            "/v1/option-sheets/generate",
            json=generate_payload(sheet_id, dated_curve),
            headers=REASON,
        )
        if resp.status_code == HTTPStatus.CONFLICT:
            report.skipped.append(name)
            continue
        if resp.status_code != HTTPStatus.CREATED:
            report.warnings.append(
                f"{name}: not generated, POST /v1/option-sheets/generate -> "
                f"{resp.status_code}: {resp.text[:400]}"
            )
            continue
        body = resp.json()
        report.created.append(f"{name} (as of {body['as_of_date']}, {body['lines']} lines)")
    return report


async def main() -> int:
    base_url = os.environ.get("QUANTRA_ORCH_URL", "http://localhost:8080")
    headers: dict[str, str] = {}
    api_key = os.environ.get("QUANTRA_SEED_API_KEY")
    if api_key:
        headers["X-API-Key"] = api_key
    async with httpx.AsyncClient(base_url=base_url, headers=headers, timeout=300.0) as client:
        prov = await client.post("/auth/provision")
        prov.raise_for_status()
        report = await seed(client)
    print(f"Option sheets via {base_url}:")
    print(f"  created ({len(report.created)}): {', '.join(report.created) or '-'}")
    print(f"  skipped ({len(report.skipped)}): {', '.join(report.skipped) or '-'}")
    for warning in report.warnings:
        print(f"  WARNING {warning}")
    missing = [w for w in report.warnings if "not generated" in w]
    if missing:
        # Loud, not silent: a sheet the bundle should hold is missing, almost
        # always because the US Treasury feed did not load (the sheets price
        # on its curve). Exit 3 so `docker compose ps -a` shows it.
        quotes = any("quote" in w.lower() for w in missing)
        print(
            f"INCOMPLETE: {len(missing)} option sheet(s) not generated"
            + (
                " (the USD Treasury curve's quotes have no value: the Treasury feed did not load)"
                if quotes
                else ""
            )
            + ". Load the feed (`docker compose run --rm treasury-ingest`, then "
            "`docker compose run --rm roll-dates`) and run "
            "`docker compose run --rm seed-option-sheets` again.",
            flush=True,
        )
        return EXIT_INCOMPLETE
    return 0


EXIT_INCOMPLETE = 3
"""Exit code when a sheet could not be generated (nothing waits on this one-shot)."""


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
