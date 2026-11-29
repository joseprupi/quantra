"""Request validation of the portfolio routes (pure pydantic)."""

from __future__ import annotations

import uuid

import pytest
from pydantic import BaseModel, ValidationError

from quantra_orchestrator.commodities.schemas import CommoditySwapPriceRequest
from quantra_orchestrator.portfolio.schemas import (
    BookCreate,
    BookUpdate,
    MarketSnapshotCreate,
    MarketSnapshotUpdate,
    PositionsAdd,
    PositionUpdate,
)
from quantra_orchestrator.pricing.bonds.models import (
    FixedBondPriceRequest,
    FloatingBondPriceRequest,
)
from quantra_orchestrator.pricing.cds.models import CdsPriceRequest
from quantra_orchestrator.pricing.equity_options.models import EquityOptionPriceRequest
from quantra_orchestrator.pricing.fx_forward.models import FxForwardPriceRequest
from quantra_orchestrator.pricing.swap_ir.models import IrSwapPriceRequest, IrSwapPriceResponse
from quantra_orchestrator.pricing.swaps_inflation.models import InflationSwapPriceRequest
from quantra_orchestrator.pricing.swaption.models import SwaptionPriceRequest


def test_book_currency_is_normalised_and_checked() -> None:
    assert BookCreate(name="Rates", currency="eur").currency == "EUR"
    with pytest.raises(ValidationError, match="ISO currency"):
        BookCreate(name="Rates", currency="EURO")


def test_book_update_refuses_null_name() -> None:
    with pytest.raises(ValidationError, match="null is not allowed"):
        BookUpdate.model_validate({"name": None})
    assert BookUpdate.model_validate({"parent_book_id": None}).parent_book_id is None


def test_positions_default_quantity_one_and_kind_checked() -> None:
    body = PositionsAdd.model_validate(
        {"positions": [{"product_kind": "swaps_ir", "trade_id": str(uuid.uuid4())}]}
    )
    assert body.positions[0].quantity == 1.0
    with pytest.raises(ValidationError):
        PositionsAdd.model_validate(
            {"positions": [{"product_kind": "futures", "trade_id": str(uuid.uuid4())}]}
        )
    with pytest.raises(ValidationError):
        PositionsAdd.model_validate({"positions": []})


def test_position_quantity_must_be_finite() -> None:
    with pytest.raises(ValidationError):
        PositionUpdate.model_validate({"quantity": float("inf")})


def test_snapshot_create_needs_scope_xor_items() -> None:
    assert (
        MarketSnapshotCreate.model_validate(
            {"name": "s", "as_of": "2025-01-15", "scope": "all"}
        ).scope
        == "all"
    )
    MarketSnapshotCreate.model_validate(
        {"name": "s", "as_of": "2025-01-15", "items": [{"kind": "curve", "id": str(uuid.uuid4())}]}
    )
    with pytest.raises(ValidationError, match="either scope"):
        MarketSnapshotCreate.model_validate({"name": "s", "as_of": "2025-01-15"})
    with pytest.raises(ValidationError, match="either scope"):
        MarketSnapshotCreate.model_validate(
            {"name": "s", "as_of": "2025-01-15", "scope": "all", "items": []}
        )


def test_frozen_snapshot_patch_is_name_and_note_only() -> None:
    MarketSnapshotUpdate.model_validate({"name": "x", "note": "y"})
    with pytest.raises(ValidationError):
        MarketSnapshotUpdate.model_validate({"as_of": "2025-01-16"})


@pytest.mark.parametrize(
    "model",
    [
        IrSwapPriceRequest,
        SwaptionPriceRequest,
        FixedBondPriceRequest,
        FloatingBondPriceRequest,
        CdsPriceRequest,
        EquityOptionPriceRequest,
        InflationSwapPriceRequest,
        FxForwardPriceRequest,
        CommoditySwapPriceRequest,
    ],
)
def test_every_price_request_takes_market_snapshot_id(model: type[BaseModel]) -> None:
    assert "market_snapshot_id" in model.model_fields


def test_price_response_reads_the_snapshot_id_of_the_request() -> None:
    from quantra_orchestrator.portfolio import context  # noqa: PLC0415
    from quantra_orchestrator.portfolio.context import MarketPin  # noqa: PLC0415

    fields = IrSwapPriceResponse.model_fields
    assert fields["market_snapshot_id"].default_factory is not None
    sid = str(uuid.uuid4())
    token = context.PIN.set(MarketPin(snapshot_id=sid, name="s", as_of=None, item_count=0))  # type: ignore[arg-type]
    try:
        assert str(fields["market_snapshot_id"].default_factory()) == sid  # type: ignore[call-arg]
    finally:
        context.PIN.reset(token)
