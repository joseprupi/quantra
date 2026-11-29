"""Stored per-trade blocks (``RUN_TRADE_BLOCKS``).

* ``store`` (default): every run (valuation, P&L passes, sensitivity) reads
  the trades' stored blocks (``app.trade_blocks``) and assembles its engine
  requests from them (:func:`~quantra_orchestrator.runs.fb_blocks.assemble`, the
  engine client's ``assemble_request``); a missing or stale block is built in
  the run and written back.
* ``off``: the 0.11.2 paths (no table read or written).

``store`` runs only against an engine of the same schema: the runner reads the
engine's ``schema_hash`` (``GET /meta``) at its start and at every run's start
(:func:`check_engine_schema`); a different or absent hash makes ``store``
behave as ``off`` with one warning, and the block status says why
(:func:`mode_reason`).

A stored block is used only when it is exactly what a fresh build would
give (:func:`block_key`): same schema key (the engine client's
``SCHEMA_HASH``, the platform version, the builders' revision:
:data:`SCHEMA_KEY`), same market context (what the
product's trade table reads from its market: :func:`context`) and same trade
version (``updated_at`` of the position's trade record and of the row it
prices, read in the same query as the body the block was built from). The
read joins the trade rows (live, same ``updated_at``), so an amended or a
deleted trade's block is never used; nothing has to run in the trade's
write transaction.

What each product's trade table reads from its market (the report
``ops/pb/report_trade_blocks.md``) is :func:`context`. Ids of curves,
indices, surfaces, models, credit curves, spots are row UUIDs read through
the snapshot pin by entity id: stable across runs and snapshots.
"""

from __future__ import annotations

import hashlib
import os
import time
from collections.abc import Mapping
from datetime import datetime
from typing import Any, Final

import httpx
import structlog

from quantra_orchestrator.api.version import ORCHESTRATOR_VERSION
from quantra_orchestrator.pricing._translator import (
    CurveRole,
    ResolvedMarketData,
    float_leg_frequency,
    forwarding_index_is_overnight,
    inflation_trade_index_id,
    resolved_credit_curve_id,
    resolved_curve_id,
    resolved_fx_spot_id,
    resolved_model_id,
    resolved_vol_surface_id,
)
from quantra_orchestrator.pricing._translator import translate_index as _translate_index
from quantra_orchestrator.pricing.bonds.engine_io import _discount_curve_id
from quantra_orchestrator.pricing.equity_options.engine_io import (
    _resolve_discount_curve_ref,
    _resolve_underlier_ref,
    _resolve_vol_surface_ref,
)
from quantra_orchestrator.pricing.swap_ir.engine_io import _resolve_curve_refs
from quantra_orchestrator.pricing.swaps_inflation.engine_io import (
    _resolve_inflation_curve_ref,
    _resolve_nominal_curve_ref,
)
from quantra_orchestrator.runs.fb_blocks import SCHEMA_HASH

_log = structlog.get_logger(__name__)

ENV: Final[str] = "RUN_TRADE_BLOCKS"
MODES: Final[frozenset[str]] = frozenset({"store", "off"})
DEFAULT_MODE: Final[str] = "store"
# The trade list of each product's request root.
TRADES_ATTR: Final[dict[str, str]] = {
    "swaps_ir": "swaps",
    "bonds_fixed": "bonds",
    "bonds_floating": "bonds",
    "cds": "cdsList",
    "swaptions": "swaptions",
    "equity_options": "options",
    "swaps_inflation": "swaps",
    "fx_forwards": "fxForwards",
    "commodity_swaps": "swaps",
}
KINDS: Final[frozenset[str]] = frozenset(TRADES_ATTR)
# Bump BUILDERS_REVISION when a trade builder changes its output without a
# version change: a stored block of another key is never used. 2: blocks
# packed by the engine client's pack_trade_block (engine 0.17.5).
BUILDERS_REVISION: Final[int] = 2
SCHEMA_KEY: Final[str] = (
    f"schema-{SCHEMA_HASH}|platform-{ORCHESTRATOR_VERSION}|builders-{BUILDERS_REVISION}"
)
_META_TIMEOUT_S: Final[float] = 2.0
_RECHECK_S: Final[float] = 60.0


class _EngineSchema:
    """What the last ``/meta`` read said about the engine's schema.

    ``checked`` False: never read in this process (``store`` is not gated;
    the runner always reads it at start). ``reason``: why ``store`` is off
    (None: the hashes are equal).
    """

    checked: bool = False
    engine_hash: str | None = None
    reason: str | None = None
    at: float = 0.0
    warned: bool = False


_engine = _EngineSchema()


def set_engine_schema(engine_hash: str | None, *, error: str | None = None) -> None:
    """Record the engine's ``schema_hash`` (``None``: absent or unreadable)."""

    _engine.checked = True
    _engine.engine_hash = engine_hash
    _engine.at = time.monotonic()
    if engine_hash == SCHEMA_HASH:
        reason = None
    elif engine_hash is None:
        reason = (
            "engine_schema_unknown: the engine reports no schema_hash"
            + (f" ({error})" if error else "")
            + f"; the platform packs for {SCHEMA_HASH[:12]}"
        )
    else:
        reason = (
            f"engine_schema_mismatch: the engine reports schema {engine_hash[:12]}, "
            f"the platform packs for {SCHEMA_HASH[:12]}"
        )
    if reason != _engine.reason:
        _engine.warned = False
    _engine.reason = reason


def reset_engine_schema() -> None:
    """Forget the last check (tests)."""

    _engine.checked = False
    _engine.engine_hash = None
    _engine.reason = None
    _engine.at = 0.0
    _engine.warned = False


def engine_schema() -> dict[str, Any]:
    return {
        "checked": _engine.checked,
        "engine_schema_hash": _engine.engine_hash,
        "schema_hash": SCHEMA_HASH,
        "reason": _engine.reason,
    }


async def check_engine_schema(url: str | None, *, max_age_s: float = 0.0) -> str | None:
    """Read the engine's ``schema_hash`` from ``GET <url>/meta`` and record it.

    Returns the reason ``store`` is off (None: same schema). ``url`` unset:
    absent. ``max_age_s`` > 0 keeps a recent result instead of reading again.
    """

    if max_age_s > 0 and _engine.checked and time.monotonic() - _engine.at < max_age_s:
        return _engine.reason
    if not url:
        set_engine_schema(None, error="ENGINE_HTTP_URL is not set")
        return _engine.reason
    try:
        async with httpx.AsyncClient(timeout=_META_TIMEOUT_S) as client:
            resp = await client.get(url.rstrip("/") + "/meta")
            resp.raise_for_status()
            meta = resp.json()
    except Exception as exc:
        set_engine_schema(None, error=f"/meta unreadable: {str(exc)[:120]}")
        return _engine.reason
    value = meta.get("schema_hash") if isinstance(meta, dict) else None
    set_engine_schema(value if isinstance(value, str) and value else None)
    return _engine.reason


def requested_mode() -> str:
    raw = os.environ.get(ENV, "").strip().lower()
    return raw if raw in MODES else DEFAULT_MODE


def mode_reason() -> str | None:
    """Why ``store`` behaves as ``off`` (None: it does not)."""

    if requested_mode() != "store":
        return None
    return _engine.reason if _engine.checked else None


def mode() -> str:
    """``store`` (default) or ``off``; ``off`` with one warning when the engine's schema differs."""

    wanted = requested_mode()
    reason = mode_reason()
    if wanted == "store" and reason is not None:
        if not _engine.warned:
            _engine.warned = True
            _log.warning(
                "orchestrator.trade_blocks.disabled",
                reason=reason,
                engine_schema_hash=_engine.engine_hash,
                schema_hash=SCHEMA_HASH,
            )
        return "off"
    return wanted


def enabled(kind: str) -> bool:
    return kind in KINDS and mode() == "store"


def block_key(
    context_key: str, priced_id: str, record_at: datetime | None, priced_at: datetime | None
) -> str:
    """The stored row's key: schema key + market context + trade version (hashed)."""

    raw = "\x1f".join(
        [
            SCHEMA_KEY,
            context_key,
            priced_id,
            record_at.isoformat() if record_at is not None else "-",
            priced_at.isoformat() if priced_at is not None else "-",
        ]
    ).encode()
    return hashlib.blake2b(raw, digest_size=20).hexdigest()


def group_key(market_key: str) -> str:
    """The runner's market-group key, hashed (stored beside the block)."""

    return "h:" + hashlib.blake2b(market_key.encode(), digest_size=16).hexdigest()


# --------------------------------------------------------------------------- market context


def _index_parts(resolved: ResolvedMarketData) -> list[str]:
    assert resolved.index is not None  # nosec B101 -- the callers' markets carry one
    index = _translate_index(resolved.index)
    tenor = index.tenor
    return [
        str(index.id),
        str(index.indexType),
        str(index.calendar),
        str(index.currency),
        str(index.dayCounter),
        str(index.fixingDays),
        f"{tenor.n}{tenor.unit}" if tenor is not None else "-",
        str(float_leg_frequency(resolved)),
        str(forwarding_index_is_overnight(resolved)),
    ]


def context(kind: str, resolved: Any, shared: Mapping[str, Any]) -> str:  # noqa: ANN401, PLR0911
    """What ``kind``'s trade table reads from its market, as one string.

    Two markets with the same context give byte-identical trade blocks for
    the same saved trade (same body, same name).
    """

    if kind == "swaps_ir":
        return "|".join([*_resolve_curve_refs(resolved), *_index_parts(resolved)])
    if kind == "swaptions":
        discount, forwarding = _resolve_curve_refs(resolved)
        models = [resolved_model_id(m) + ":" + str(m.kind) for m in resolved.models[:1]]
        surfaces = [resolved_vol_surface_id(v) for v in resolved.vol_surfaces[:1]]
        return "|".join([discount, forwarding, *surfaces, *models, *_index_parts(resolved)])
    if kind == "bonds_fixed":
        return _discount_curve_id(resolved)
    if kind == "bonds_floating":
        discount = _discount_curve_id(resolved)
        projection = resolved.curve_id_for_role(CurveRole.PROJECTION) or discount
        return "|".join([discount, projection, *_index_parts(resolved)])
    if kind == "cds":
        discount = resolved.curve_id_for_role(CurveRole.DISCOUNT) or (
            resolved_curve_id(resolved.curves[0]) if resolved.curves else ""
        )
        credit = resolved_credit_curve_id(resolved.credit_curve)
        # as_of: the protection start / upfront date of a seasoned CDS.
        return "|".join([discount, credit, str(shared.get("as_of"))])
    if kind == "equity_options":
        return "|".join(
            [
                _resolve_discount_curve_ref(resolved),
                _resolve_vol_surface_ref(resolved),
                _resolve_underlier_ref(resolved),
            ]
        )
    if kind == "swaps_inflation":
        swap_kind = str(shared.get("swap_kind"))
        return "|".join(
            [
                swap_kind,
                _resolve_nominal_curve_ref(resolved),
                _resolve_inflation_curve_ref(resolved),
                inflation_trade_index_id(resolved.inflation_index, swap_kind=swap_kind),
            ]
        )
    if kind == "fx_forwards":
        curves = sorted(
            f"{resolved_curve_id(c)}:{c.name}:{getattr(c, 'currency', None)}"
            for c in resolved.curves
        )
        spots = sorted(f"{resolved_fx_spot_id(s)}:{s.name}" for s in resolved.fx_spots)
        return "|".join(["c", *curves, "s", *spots])
    if kind == "commodity_swaps":
        return repr(tuple(resolved.market.legs))
    msg = f"no block context for {kind}"
    raise KeyError(msg)


# --------------------------------------------------------------------------- per-trade parts


def _pick(body: Mapping[str, Any], keys: tuple[str, ...]) -> dict[str, Any]:
    return {k: body[k] for k in keys if k in body}


def routing_body(kind: str, request: Mapping[str, Any] | None) -> dict[str, Any]:
    """The part of a saved body the runner reads without the full trade.

    The fixing pre-flight (:func:`.fixings._leg`), the FX decoder's
    reporting currency and the P&L cash pass's swap side; nothing else reads
    ``entry.request`` once the block exists (a probe or a fallback loads the
    full body).
    """

    body = request or {}
    if kind in ("swaps_ir", "swaptions"):
        leg = body.get("floating_leg") or {}
        schedule = leg.get("schedule") or {}
        return {
            # swap_type: the P&L cash pass's sign (pnl/cash.py).
            **_pick(body, ("effective_date", "termination_date", "swap_type")),
            "floating_leg": {
                **_pick(
                    leg,
                    (
                        "fixing_days",
                        "in_arrears",
                        "lookback_days",
                        "lockout_days",
                        "apply_observation_shift",
                    ),
                ),
                "schedule": _pick(schedule, ("frequency", "convention")),
            },
        }
    if kind == "bonds_floating":
        return _pick(
            body,
            (
                "effective_date",
                "issue_date",
                "termination_date",
                "maturity_date",
                "frequency",
                "convention",
                "fixing_days",
                "in_arrears",
            ),
        )
    if kind == "fx_forwards":
        return _pick(body, ("reporting_currency", "quote_currency"))
    return {}


__all__ = [
    "DEFAULT_MODE",
    "ENV",
    "KINDS",
    "SCHEMA_HASH",
    "SCHEMA_KEY",
    "TRADES_ATTR",
    "block_key",
    "check_engine_schema",
    "context",
    "enabled",
    "engine_schema",
    "group_key",
    "mode",
    "mode_reason",
    "requested_mode",
    "reset_engine_schema",
    "routing_body",
    "set_engine_schema",
]
