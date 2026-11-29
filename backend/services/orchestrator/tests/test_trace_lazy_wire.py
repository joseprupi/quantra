"""The engine_request trace stage keeps the wire bytes undecoded until it is read.

Decoding the request back to JSON on every priced trade cost a third of the
per-trade route in the portfolio bench. The stage now stores the base64 bytes
(``decoded_on_read``) and ``GET /v1/traces/{id}`` decodes them
(:func:`expand_engine_wire`). These tests pin that the read view is exactly
the eager one, that oversized requests still decode eagerly, that the stage
summary still names the registered indices, and the ``X-Quantra-Trace: off``
opt-out.
"""

from __future__ import annotations

import json
import uuid
from typing import Any

from starlette.requests import Request

from quantra_common.engine_client import EngineRpc, EngineWireRecord
from quantra_orchestrator.pricing.swap_ir.engine_io import (
    build_swap_ir_request,
    decode_swap_ir_request_wire,
)
from quantra_orchestrator.tracing import TraceRecorder, trace_opted_out
from quantra_orchestrator.tracing.stages import (
    build_engine_request_payload,
    expand_engine_wire,
    record_engine_request_wire,
)

from .test_swap_ir_engine_io import _resolved, _resolved_curve, _trade


class _Capturing:
    def __init__(self, record: EngineWireRecord) -> None:
        self.last_request = record


def _wire(n_points: int = 1) -> EngineWireRecord:
    resolved = _resolved(curves=[_resolved_curve(uuid.uuid4())])
    trades = [_trade(f"t-{i}") for i in range(n_points)]
    return EngineWireRecord(
        rpc=EngineRpc.PRICE_VANILLA_SWAP.value,
        request_bytes=build_swap_ir_request(trades, resolved=resolved),
    )


def _recorded(record: EngineWireRecord, *, max_payload_bytes: int = 65536) -> dict[str, Any]:
    trace = TraceRecorder(
        request_id="r",
        owner_uid="u",
        rw_engine=object(),  # type: ignore[arg-type]
        enabled=True,
        max_payload_bytes=max_payload_bytes,
    )
    record_engine_request_wire(
        trace,
        assembled_request={"as_of": "2026-05-13"},
        capturing_engine=_Capturing(record),  # type: ignore[arg-type]
        decode=decode_swap_ir_request_wire,
    )
    (event,) = trace._events  # the buffered stage is the unit under test
    return {"payload": json.loads(event.payload_json or "null"), "summary": event.summary}


def test_stored_stage_keeps_bytes_and_the_read_view_equals_the_eager_one() -> None:
    record = _wire()
    stored = _recorded(record)
    wire = stored["payload"]["engine_wire"]
    assert wire["decoded_on_read"] is True
    assert "decoded" not in wire
    eager = build_engine_request_payload(
        assembled_request={"as_of": "2026-05-13"}, wire=record, decode=decode_swap_ir_request_wire
    )
    assert expand_engine_wire(stored["payload"]) == json.loads(json.dumps(eager))


def test_stage_summary_still_names_the_indices() -> None:
    record = _wire()
    eager = build_engine_request_payload(
        assembled_request={}, wire=record, decode=decode_swap_ir_request_wire
    )
    stored = _recorded(record)
    assert "curve registers index" in stored["summary"]
    assert "include_flows=true" in stored["summary"]
    assert stored["summary"].startswith("Sent PriceVanillaSwap to the engine (")
    assert eager["engine_wire"]["decoded"]["pricing"]["rates"]["indices"]


def test_a_request_too_big_for_the_cap_is_decoded_eagerly() -> None:
    record = _wire()
    stored = _recorded(record, max_payload_bytes=512)
    # Truncated preview, but the readable view leads it, as before.
    assert "decoded_on_read" not in stored["payload"].get("preview", "")


def test_other_payloads_pass_through_the_read_unchanged() -> None:
    payload = {"engine_wire": {"sent": False}, "assembled_request": {}}
    assert expand_engine_wire(payload) is payload
    assert expand_engine_wire(None) is None
    assert expand_engine_wire([1]) == [1]


def _request(headers: dict[str, str]) -> Request:
    return Request(
        {
            "type": "http",
            "headers": [(k.lower().encode(), v.encode()) for k, v in headers.items()],
        }
    )


def test_trace_opt_out_header() -> None:
    assert trace_opted_out(_request({"X-Quantra-Trace": "off"}))
    assert trace_opted_out(_request({"x-quantra-trace": " OFF "}))
    assert not trace_opted_out(_request({"X-Quantra-Trace": "on"}))
    assert not trace_opted_out(_request({}))
