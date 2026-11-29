"""Orchestrator route modules.

Each module owns a coherent slice of the public surface; ``register_all``
mounts every router on the FastAPI app:

* ``health`` / ``ready`` / ``metrics`` / ``version`` — service metadata.
* ``auth`` — ``/auth/whoami`` and ``/auth/provision``.
* ``data`` — the ``/v1/<entity>`` CRUD routers (reference data and saved
  products) and the read-only ``/v1/pricing-history``.
* ``option_sheets`` / ``option_quotes`` — listed-option quote sheets.
* ``market_data_*`` — market-data import, series management, latest date.
* ``curve_preview``, ``calendar``, ``vol_tools``, ``equity_vol`` — tool
  routes that call the engine without pricing a saved trade.
* ``import_doc`` — ``/v1/import`` of an engine-format document.
* ``traces`` — per-request pricing traces.
* ``portfolio.*`` — books, positions and market snapshots.
* ``debug_md`` / ``debug_engine`` — verification-only routes, not part of
  the public API.
* ``pricing.*`` — the ``POST /v1/price/<product>`` routes.
"""

from fastapi import FastAPI

from quantra_orchestrator.api import (
    auth,
    calendar,
    curve_preview,
    data,
    debug_engine,
    debug_md,
    equity_vol,
    health,
    import_doc,
    market_data_import,
    market_data_latest,
    market_data_series,
    metrics,
    option_quotes,
    option_sheets,
    ready,
    traces,
    version,
    vol_tools,
)
from quantra_orchestrator.commodities.api import router as commodities_router
from quantra_orchestrator.pnl.api import router as pnl_router
from quantra_orchestrator.portfolio.api_books import (
    books_router,
    positions_router,
    trade_positions_router,
)
from quantra_orchestrator.portfolio.api_snapshots import router as market_snapshots_router
from quantra_orchestrator.portfolio.api_trades import router as trades_router
from quantra_orchestrator.portfolio.api_valuations import router as valuations_router
from quantra_orchestrator.pricing.bonds import router as bonds_router
from quantra_orchestrator.pricing.cds import router as cds_router
from quantra_orchestrator.pricing.equity_options import (
    router as equity_options_router,
)
from quantra_orchestrator.pricing.fx_forward import router as fx_forward_router
from quantra_orchestrator.pricing.swap_ir import router as swap_ir_router
from quantra_orchestrator.pricing.swaps_inflation import (
    router as swaps_inflation_router,
)
from quantra_orchestrator.pricing.swaption import router as swaption_router
from quantra_orchestrator.runs.api import book_value_router
from quantra_orchestrator.runs.api import router as runs_router
from quantra_orchestrator.runs.blocks_api import router as trade_blocks_router
from quantra_orchestrator.runs.sensitivity_api import router as sensitivity_router


def register_all(app: FastAPI) -> None:
    """Mount every route module on ``app``."""

    app.include_router(health.router)
    app.include_router(version.router)
    app.include_router(ready.router)
    app.include_router(metrics.router)
    app.include_router(auth.router)
    app.include_router(debug_md.router)
    app.include_router(debug_engine.router)
    app.include_router(traces.router)
    app.include_router(curve_preview.router)
    app.include_router(calendar.router)
    app.include_router(vol_tools.router)
    app.include_router(option_quotes.router)
    app.include_router(option_sheets.router)
    app.include_router(equity_vol.router)
    app.include_router(market_data_import.router)
    app.include_router(import_doc.router)
    app.include_router(market_data_series.router)
    app.include_router(market_data_latest.router)
    # Before the data routers: ``POST /v1/commodity-curves/build`` sits next to
    # the commodity-curve CRUD routes.
    app.include_router(commodities_router)
    data.register_data(app)
    # Portfolio: books, positions, market snapshots.
    app.include_router(books_router)
    app.include_router(positions_router)
    app.include_router(trade_positions_router)
    app.include_router(market_snapshots_router)
    app.include_router(trades_router)
    # The valuations of one trade over time (its pricing-history rows).
    app.include_router(valuations_router)
    # Valuation runs (queued here, executed by the runner process).
    app.include_router(sensitivity_router)
    app.include_router(runs_router)
    app.include_router(book_value_router)
    # Stored per-trade blocks of a book (status, build run).
    app.include_router(trade_blocks_router)
    # P&L reports between two runs (computed by the runner process).
    app.include_router(pnl_router)
    app.include_router(swap_ir_router)
    app.include_router(swaption_router)
    app.include_router(bonds_router)
    app.include_router(cds_router)
    app.include_router(equity_options_router)
    app.include_router(swaps_inflation_router)
    app.include_router(fx_forward_router)


__all__ = ["register_all"]
