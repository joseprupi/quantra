"""List (and optionally soft-delete) demo entities that no longer price.

On a demo install the seeded examples carry a ``seed_example`` marker and roll
with the live date (``roll-curve-dates``). Everything else was created by a
visitor or an older seed; some of it no longer prices because its curves are
frozen at their creation date or reference quotes this install does not have.
This script finds those entities by ASKING THE ORCHESTRATOR:

* every saved trade (the by-reference rows of the eight product tables) is
  priced by id at its own as-of (``pricing.as_of_date`` / ``as_of`` stored on
  the trade, else the date the portal defaults to: the latest BoE SONIA OIS
  date, or the latest US Treasury date without the BoE feeds);
* every curve is bootstrapped (``POST /v1/curve-preview``) at its own
  ``reference_date``.

A trade or curve that answers 4xx/5xx is a candidate, listed with the typed
error code and message. Portal "Save" wrapper rows that point at a failing
trade are listed with it (deleting the wrapper cascades to its trade).
Entities with the marker are never candidates; vol surfaces, credit curves,
indices and curve sets are not priced on their own and never deleted here.

Default is a dry run (prints the list, changes nothing). ``--apply`` soft
deletes every candidate with ``X-Change-Reason: pruned: does not price on
this install``; each one is restorable (``POST /v1/<entity>/<id>:restore``,
or the History panel in the portal).

Usage::

    QUANTRA_ORCH_URL=http://localhost:8080 python scripts/prune_demo_entities.py
    QUANTRA_ORCH_URL=... python scripts/prune_demo_entities.py --json
    QUANTRA_ORCH_URL=... python scripts/prune_demo_entities.py --apply
    QUANTRA_ORCH_URL=... python scripts/prune_demo_entities.py --examples  # check the seeded set
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import sys
from dataclasses import asdict, dataclass, field
from datetime import date
from http import HTTPStatus
from typing import Any

import httpx

SEED_MARKER_KEY = "seed_example"
# The portal's As-Of default: the BoE SONIA OIS date when the Bank of England
# feeds are on, else the US Treasury date, else the latest date of any series.
LATEST_DATE_PREFIXES = ("GBP.RATES.BOE.OIS.", "USD.RATES.UST.OFFICIAL.")
CHANGE_REASON = "pruned: does not price on this install"
_ISO_LEN = len("YYYY-MM-DD")
_MESSAGE_LEN = 400


@dataclass(frozen=True, slots=True)
class Product:
    table: str
    crud_path: str
    price_path: str
    id_key: str


PRODUCTS: tuple[Product, ...] = (
    Product("swaps_ir", "/v1/swaps/ir", "/v1/price/swap/ir", "swap_id"),
    Product("swaptions", "/v1/swaptions", "/v1/price/swaption", "swaption_id"),
    Product("bonds_fixed", "/v1/bonds/fixed", "/v1/price/bonds/fixed", "bond_id"),
    Product("bonds_floating", "/v1/bonds/floating", "/v1/price/bonds/floating", "bond_id"),
    Product("cds", "/v1/cds", "/v1/price/cds", "cds_id"),
    Product("equity_options", "/v1/equity-options", "/v1/price/equity-option", "equity_option_id"),
    Product("swaps_inflation", "/v1/swaps/inflation", "/v1/price/swaps/inflation", "swap_id"),
    Product("fx_forwards", "/v1/fx-forwards", "/v1/price/fx-forward", "fx_forward_id"),
)


@dataclass(slots=True)
class Finding:
    """One checked entity (a candidate when ``ok`` is False and unmarked)."""

    table: str
    id: str
    name: str
    as_of: str | None
    ok: bool
    status: int | None = None
    code: str | None = None
    message: str | None = None
    npv: float | None = None
    marked: bool = False
    wrappers: list[dict[str, str]] = field(default_factory=list)


def _marked(container: Any) -> bool:  # noqa: ANN401 -- JSON
    return isinstance(container, dict) and isinstance(container.get(SEED_MARKER_KEY), dict)


def _own_as_of(request: dict[str, Any]) -> str | None:
    pricing = request.get("pricing")
    for source in (pricing if isinstance(pricing, dict) else {}, request):
        for key in ("as_of_date", "as_of", "asOfDate"):
            value = source.get(key)
            if isinstance(value, str) and len(value) >= _ISO_LEN:
                return value[:_ISO_LEN]
    return None


def _error_summary(resp: httpx.Response) -> tuple[str | None, str]:
    """``(code, message)`` from the orchestrator error envelope."""

    try:
        payload = resp.json()
    except ValueError:
        return None, resp.text[:_MESSAGE_LEN]
    if not isinstance(payload, dict):
        return None, json.dumps(payload)[:_MESSAGE_LEN]
    err = payload.get("error")
    if isinstance(err, dict):  # nested envelope variant
        return err.get("code"), str(err.get("message") or "")[:_MESSAGE_LEN]
    message = err if isinstance(err, str) else payload.get("detail", payload)
    code = payload.get("code")
    text = message if isinstance(message, str) else json.dumps(message)
    return (code if isinstance(code, str) else None), text[:_MESSAGE_LEN]


async def _list_all(client: httpx.AsyncClient, path: str) -> list[dict[str, Any]]:
    items: list[dict[str, Any]] = []
    offset = 0
    while True:
        resp = await client.get(
            path, params={"limit": 200, "offset": offset, "include_graph_rows": "true"}
        )
        resp.raise_for_status()
        page = resp.json()
        items.extend(page.get("items", []))
        if not page.get("page", {}).get("has_more"):
            return items
        offset += 200


async def latest_date(client: httpx.AsyncClient) -> str:
    for params in (*({"prefix": p} for p in LATEST_DATE_PREFIXES), {}):
        resp = await client.get("/v1/market-data/latest-date", params=params)
        if resp.status_code == HTTPStatus.OK and resp.json().get("latest_date"):
            return str(resp.json()["latest_date"])
    return date.today().isoformat()


async def check_products(
    client: httpx.AsyncClient, default_as_of: str, *, examples: bool
) -> list[Finding]:
    findings: list[Finding] = []
    for product in PRODUCTS:
        rows = await _list_all(client, product.crud_path)
        wrappers_by_app_id: dict[str, list[dict[str, str]]] = {}
        graph_rows: list[dict[str, Any]] = []
        for row in rows:
            request = row.get("request") or {}
            if request.get("__wrapper__"):
                inner = request.get("request") if isinstance(request.get("request"), dict) else {}
                app_id = request.get("appId") or (inner or {}).get("appId")
                if isinstance(app_id, str):
                    wrappers_by_app_id.setdefault(app_id, []).append(
                        {"id": str(row["id"]), "name": str(row.get("name") or "")}
                    )
                continue
            graph_rows.append(row)
        for row in graph_rows:
            request = row.get("request") or {}
            marked = _marked(request)
            if marked != examples:
                continue
            as_of = _own_as_of(request) or default_as_of
            resp = await client.post(
                product.price_path, json={product.id_key: str(row["id"]), "as_of": as_of}
            )
            finding = Finding(
                table=product.table,
                id=str(row["id"]),
                name=str(row.get("name") or ""),
                as_of=as_of,
                ok=resp.status_code == HTTPStatus.OK,
                status=resp.status_code,
                marked=marked,
                wrappers=wrappers_by_app_id.get(str(row["id"]), []),
            )
            if finding.ok:
                result = resp.json().get("result") or {}
                npv = result.get("npv")
                finding.npv = float(npv) if isinstance(npv, (int, float)) else None
            else:
                finding.code, finding.message = _error_summary(resp)
            findings.append(finding)
    return findings


def _preview_payload(curve: dict[str, Any]) -> dict[str, Any]:
    body = curve.get("body") or {}
    entry: dict[str, Any] = {
        "name": curve.get("name"),
        "currency": curve.get("currency"),
        "day_counter": curve.get("day_counter"),
        "reference_date": curve.get("reference_date"),
        "points": curve.get("points") or [],
    }
    for key in ("interpolator", "bootstrap_trait", "role"):
        if key in body:
            entry[key] = body[key]
    return {
        "pricing": {"as_of_date": curve.get("reference_date"), "curves": [entry]},
        "queries": [{}],
    }


async def check_curves(client: httpx.AsyncClient, *, examples: bool) -> list[Finding]:
    findings: list[Finding] = []
    for curve in await _list_all(client, "/v1/curves"):
        body = curve.get("body") or {}
        marked = _marked(body)
        if marked != examples or not curve.get("reference_date"):
            continue
        # Inflation curves bootstrap only against a nominal curve + index: they
        # are checked through the inflation trades that use them.
        if body.get("role") == "inflation" or not curve.get("points"):
            continue
        resp = await client.post("/v1/curve-preview", json=_preview_payload(curve))
        finding = Finding(
            table="curves",
            id=str(curve["id"]),
            name=str(curve.get("name") or ""),
            as_of=str(curve.get("reference_date")),
            ok=resp.status_code == HTTPStatus.OK,
            status=resp.status_code,
            marked=marked,
        )
        if not finding.ok:
            finding.code, finding.message = _error_summary(resp)
        findings.append(finding)
    return findings


async def apply(client: httpx.AsyncClient, candidates: list[Finding]) -> list[str]:
    paths = {p.table: p.crud_path for p in PRODUCTS} | {"curves": "/v1/curves"}
    done: list[str] = []
    for finding in candidates:
        path = paths[finding.table]
        targets = [w["id"] for w in finding.wrappers] or [finding.id]
        for target in targets:
            resp = await client.delete(
                f"{path}/{target}", headers={"X-Change-Reason": CHANGE_REASON}
            )
            if resp.status_code not in (HTTPStatus.NO_CONTENT, HTTPStatus.NOT_FOUND):
                raise RuntimeError(f"DELETE {path}/{target} -> {resp.status_code}: {resp.text}")
            done.append(f"{finding.table}/{target}")
    return done


def _print_table(findings: list[Finding], title: str) -> None:
    print(title)
    if not findings:
        print("  (none)")
        return
    for f in findings:
        state = f"NPV {f.npv:,.2f}" if f.ok and f.npv is not None else ("ok" if f.ok else "FAILS")
        print(f"  [{f.table}] {f.name!r} id={f.id} as_of={f.as_of} -> {state}")
        if not f.ok:
            print(f"      {f.status} {f.code or '-'}: {f.message}")
        for w in f.wrappers:
            print(f"      portal row {w['name']!r} id={w['id']} (deleted with it)")


async def run(args: argparse.Namespace) -> int:
    base_url = os.environ.get("QUANTRA_ORCH_URL", "http://localhost:8080")
    headers: dict[str, str] = {}
    api_key = os.environ.get("QUANTRA_SEED_API_KEY")
    if api_key:
        headers["X-API-Key"] = api_key
    async with httpx.AsyncClient(base_url=base_url, headers=headers, timeout=180.0) as client:
        default_as_of = await latest_date(client)
        findings = await check_products(client, default_as_of, examples=args.examples)
        findings += await check_curves(client, examples=args.examples)
        failing = [f for f in findings if not f.ok]
        if args.json:
            print(
                json.dumps(
                    {
                        "orchestrator": base_url,
                        "default_as_of": default_as_of,
                        "mode": "examples" if args.examples else "candidates",
                        "checked": len(findings),
                        "failing": [asdict(f) for f in failing],
                        "pricing": [asdict(f) for f in findings if f.ok],
                    },
                    indent=2,
                )
            )
        else:
            label = "seeded examples" if args.examples else "unmarked entities"
            print(f"{base_url}: default As-Of {default_as_of}; {len(findings)} {label} checked")
            _print_table(
                failing,
                "Failing (prune candidates):" if not args.examples else "Failing examples:",
            )
            _print_table([f for f in findings if f.ok], "Pricing (kept):")
        if args.examples:
            return 1 if failing else 0
        if args.apply and failing:
            done = await apply(client, failing)
            print(
                f"Soft-deleted {len(done)} rows (restorable): {', '.join(done)}",
                file=sys.stderr if args.json else sys.stdout,
            )
        elif failing and not args.json:
            print(f"Dry run: {len(failing)} candidates; nothing changed (use --apply).")
    return 0


def _parse(argv: list[str] | None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--dry-run", action="store_true", default=True, help="List only (default).")
    mode.add_argument("--apply", action="store_true", help="Soft-delete every candidate.")
    mode.add_argument(
        "--examples",
        action="store_true",
        help="Check the SEEDED examples instead (never deletes; exit 1 if one fails).",
    )
    parser.add_argument("--json", action="store_true", help="Machine-readable output.")
    return parser.parse_args(argv)


if __name__ == "__main__":
    sys.exit(asyncio.run(run(_parse(sys.argv[1:]))))
