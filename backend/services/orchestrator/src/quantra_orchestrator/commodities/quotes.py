"""Linked prices of commodity curves: the one place they are resolved.

A month price or an average quote of a commodity curve is either a typed value
(``price``) or a link to a market-data series (``quote_id``). Before any engine
call the links are read at the curve's ``as_of_date`` with the same lookup the
rate curves use (:meth:`MdClient.resolve_quotes`: the latest value on or before
the date, within ``MD_MAX_QUOTE_AGE_DAYS``) and substituted into the body; the
engine never sees a series id.

Used by ``POST /v1/commodity-curves/build`` and ``POST /v1/price/swap/commodity``
(stored and inline curves alike). A link with no value is
``commodity_quote_resolution_failed`` (422), one ``details`` entry per missing
row naming the series, the date and the row.
"""

from __future__ import annotations

import time
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import date, datetime
from typing import Any
from uuid import UUID

from quantra_common.md_client import MdClient, MdClientError
from quantra_common.types.market_data import ResolvedQuote
from quantra_orchestrator.commodities import errors as cerr
from quantra_orchestrator.commodities.schemas import (
    CommodityCurveBody,
    ResolvedPriceQuote,
)
from quantra_orchestrator.md import map_md_client_error
from quantra_orchestrator.pricing._snapshots import annotate_stale_quotes
from quantra_orchestrator.pricing.swap_ir.models import ResolvedQuoteValue
from quantra_orchestrator.tracing import TraceRecorder, elapsed_ms, record_md_resolve

_IDS_SHOWN = 5


@dataclass(frozen=True, slots=True)
class PriceLink:
    """One linked row of a curve body."""

    quote_id: str
    field: str
    month: str | None = None
    average_quote: int | None = None

    @property
    def path(self) -> str:
        return f"{self.field}.quote_id"


def links_of(curve: CommodityCurveBody) -> list[PriceLink]:
    """The linked rows of ``curve``, months first, in body order."""

    out = [
        PriceLink(quote_id=m.quote_id, field=f"contract.months[{i}]", month=m.month)
        for i, m in enumerate(curve.contract.months)
        if m.quote_id is not None
    ]
    out.extend(
        PriceLink(quote_id=q.quote_id, field=f"average_quotes[{i}]", average_quote=i)
        for i, q in enumerate(curve.average_quotes)
        if q.quote_id is not None
    )
    return out


@dataclass(slots=True)
class ResolvedCurve:
    """A curve body with every link replaced by its value + what was read."""

    body: CommodityCurveBody
    resolved: list[ResolvedPriceQuote]


def _day(value: datetime | None, fallback: date) -> date:
    return value.date() if isinstance(value, datetime) else fallback


def substitute(
    curve: CommodityCurveBody, values: dict[str, ResolvedPriceQuote]
) -> CommodityCurveBody:
    """``curve`` with every linked row typed (``price`` = the value read, no ``quote_id``)."""

    months = [
        m.model_copy(update={"price": values[f"contract.months[{i}]"].value, "quote_id": None})
        if m.quote_id is not None
        else m
        for i, m in enumerate(curve.contract.months)
    ]
    quotes = [
        q.model_copy(update={"price": values[f"average_quotes[{i}]"].value, "quote_id": None})
        if q.quote_id is not None
        else q
        for i, q in enumerate(curve.average_quotes)
    ]
    contract = curve.contract.model_copy(update={"months": months})
    return curve.model_copy(update={"contract": contract, "average_quotes": quotes})


async def resolve_curves(
    curves: Sequence[CommodityCurveBody],
    *,
    entity_ids: Sequence[UUID | None],
    md_client: MdClient,
    trace: TraceRecorder | None = None,
) -> list[ResolvedCurve]:
    """Resolve the links of ``curves`` (each at its own ``as_of_date``).

    One ``resolve_quotes`` call per distinct as-of date. Curves without links
    pass through unchanged (no market-data call at all).
    """

    links = [links_of(c) for c in curves]
    by_date: dict[date, list[str]] = {}
    for curve, curve_links in zip(curves, links, strict=True):
        ids = by_date.setdefault(curve.as_of_date, [])
        ids.extend(link.quote_id for link in curve_links if link.quote_id not in ids)
    by_date = {d: ids for d, ids in by_date.items() if ids}
    if not by_date:
        return [ResolvedCurve(body=c, resolved=[]) for c in curves]

    started = time.monotonic()
    results: dict[date, dict[str, ResolvedQuote]] = {}
    for as_of, ids in by_date.items():
        try:
            found = await md_client.resolve_quotes(ids, as_of)
        except MdClientError as exc:
            shown = ",".join(ids[:_IDS_SHOWN]) + ("..." if len(ids) > _IDS_SHOWN else "")
            raise map_md_client_error(exc, canonical_id=shown, as_of=as_of.isoformat()) from exc
        results[as_of] = {r.canonical_id: r for r in found}

    if trace is not None:
        _record(trace, by_date, results, elapsed_ms(started))

    out: list[ResolvedCurve] = []
    missing: list[dict[str, Any]] = []
    for curve, entity_id, curve_links in zip(curves, entity_ids, links, strict=True):
        got = results.get(curve.as_of_date, {})
        values: dict[str, ResolvedPriceQuote] = {}
        for link in curve_links:
            hit = got.get(link.quote_id)
            if hit is None or not hit.found or hit.value is None:
                missing.append(_missing_detail(curve, entity_id, link))
                continue
            values[link.field] = ResolvedPriceQuote(
                field=link.field,
                path=link.path,
                quote_id=link.quote_id,
                value=float(hit.value),
                date=_day(hit.resolved_as_of, curve.as_of_date),
                source=hit.source or hit.vendor_id,
                source_label=hit.source_label,
                month=link.month,
                average_quote=link.average_quote,
            )
        if not missing:
            out.append(
                ResolvedCurve(
                    body=substitute(curve, values) if values else curve,
                    resolved=[values[link.field] for link in curve_links],
                )
            )
    if missing:
        all_results = [r for per_date in results.values() for r in per_date.values()]
        raise annotate_stale_quotes(
            cerr.quote_resolution_failed(_missing_message(missing), missing),
            all_results,
            [d["canonical_id"] for d in missing],
        )
    return out


def _missing_detail(
    curve: CommodityCurveBody, entity_id: UUID | None, link: PriceLink
) -> dict[str, Any]:
    detail: dict[str, Any] = {
        "canonical_id": link.quote_id,
        "quote_id": link.quote_id,
        "as_of": curve.as_of_date.isoformat(),
        "field": link.field,
        "path": link.path,
        "commodity_curve": curve.name,
        "product": cerr.PRODUCT,
    }
    if entity_id is not None:
        detail["commodity_curve_id"] = str(entity_id)
    if link.month is not None:
        detail["month"] = link.month
    if link.average_quote is not None:
        detail["average_quote"] = link.average_quote
    return detail


def _missing_message(missing: Sequence[dict[str, Any]]) -> str:
    shown = "; ".join(
        f"{d['quote_id']} ({d['commodity_curve']} {d['field']})" for d in missing[:_IDS_SHOWN]
    )
    more = f"; and {len(missing) - _IDS_SHOWN} more" if len(missing) > _IDS_SHOWN else ""
    dates = sorted({str(d["as_of"]) for d in missing})
    return (
        f"Market data has no value at {', '.join(dates)} for {len(missing)} linked price(s): "
        f"{shown}{more}. Add the value in the Quote Book (or POST /v1/market-data/import), "
        "or type the price instead of the link."
    )


def _record(
    trace: TraceRecorder,
    by_date: dict[date, list[str]],
    results: dict[date, dict[str, ResolvedQuote]],
    duration_ms: float,
) -> None:
    resolved: list[ResolvedQuoteValue] = []
    requested: list[str] = []
    for as_of, ids in by_date.items():
        requested.extend(ids)
        for cid in ids:
            hit = results.get(as_of, {}).get(cid)
            if hit is not None and hit.found and hit.value is not None:
                resolved.append(
                    ResolvedQuoteValue(
                        canonical_id=cid,
                        as_of=_day(hit.resolved_as_of, as_of),
                        value=float(hit.value),
                        source=hit.source or hit.vendor_id,
                    )
                )
    record_md_resolve(
        trace,
        requested_canonical_ids=requested,
        resolved_quotes=resolved,
        duration_ms=duration_ms,
    )


def enrich_refusal(details: dict[str, Any], resolved: Sequence[ResolvedPriceQuote]) -> None:
    """Name the series on a refused build's row (and its ``depends_on``) when it is linked."""

    by_field = {r.field: r for r in resolved}
    hit = by_field.get(str(details.get("field") or ""))
    if hit is not None:
        details["quote_id"] = hit.quote_id
        details["resolved_value"] = hit.value
        details["resolved_date"] = hit.date.isoformat()
    by_month = {r.month: r for r in resolved if r.month is not None}
    by_quote = {r.average_quote: r for r in resolved if r.average_quote is not None}
    for dep in details.get("depends_on") or []:
        if not isinstance(dep, dict):
            continue
        month, quote = dep.get("month"), dep.get("average_quote")
        linked = (by_month.get(month) if isinstance(month, str) else None) or (
            by_quote.get(quote) if isinstance(quote, int) else None
        )
        if linked is not None:
            dep["quote_id"] = linked.quote_id


__all__ = [
    "PriceLink",
    "ResolvedCurve",
    "enrich_refusal",
    "links_of",
    "resolve_curves",
    "substitute",
]
