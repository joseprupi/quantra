"""Index fixings read from a market-data series (``body.fixings_source``).

The resolver (:mod:`quantra_orchestrator.pricing.fixings`): parsing, unit
conversion, lag, weekends, the window it reads, the merge with manual
fixings (a manual value wins), provenance, the translator guard, the errors
that name the series, and the snapshot client that answers from frozen values.
"""

from __future__ import annotations

import asyncio
import uuid
from dataclasses import dataclass, field
from datetime import date, timedelta
from typing import Any

import pytest

from quantra_common.engine_client._generated.quantra.PriceOisSwapRequest import (
    PriceOisSwapRequest,
)
from quantra_common.md_client import MdTransportError
from quantra_common.types import SeriesPoint
from quantra_orchestrator.data import index_checks
from quantra_orchestrator.engine.errors import EngineMissingFixingError
from quantra_orchestrator.md import MdUnreachableError
from quantra_orchestrator.portfolio.context import MarketPin
from quantra_orchestrator.portfolio.pinning import SnapshotFixingsReader, SnapshotQuoteClient
from quantra_orchestrator.portfolio.snapshots import (
    PinnedItem,
    fixing_series,
    freeze_fixings,
    references,
)
from quantra_orchestrator.pricing import fixings as fx
from quantra_orchestrator.pricing._translator import (
    CurveTranslationError,
    ResolvedMarketData,
    translate_index,
)
from quantra_orchestrator.pricing.fixings import (
    FixingsSeriesNotFoundError,
    FixingsSource,
    FixingsSourceInvalidError,
    parse_fixings_source,
    provenance_of,
    resolve_index_fixings,
    to_fixings,
    with_resolved_fixings,
)
from quantra_orchestrator.pricing.swap_ir.engine_io import build_swap_ir_request
from quantra_orchestrator.pricing.swap_ir.models import IrSwapTrade, ResolvedCurve, ResolvedIndex
from quantra_orchestrator.runs import pins

SERIES = "USD.RATES.FRED.SOFR.1D.RATE"
AS_OF = date(2026, 11, 20)  # a Friday


def _pt(day: str, value: float, units: str | None = "decimal_rate") -> SeriesPoint:
    return SeriesPoint(
        canonical_id=SERIES, as_of=date.fromisoformat(day), value=value, units=units, source="fred"
    )


@dataclass
class FakeReader:
    points: list[SeriesPoint]
    calls: list[tuple[str, date, date]] = field(default_factory=list)

    async def series_points(self, canonical_id: str, start: date, end: date) -> list[SeriesPoint]:
        self.calls.append((canonical_id, start, end))
        return [p for p in self.points if start <= p.as_of <= end]


def _sofr(**body: Any) -> ResolvedIndex:
    base: dict[str, Any] = {
        "id": "SOFR",
        "tenor": {"n": 1, "unit": "Days"},
        "fixing_days": 0,
        "fixings_source": {"kind": "series", "quote_id": SERIES},
    }
    base.update(body)
    return ResolvedIndex(
        id=None,
        name="SOFR",
        kind="Overnight",
        currency="USD",
        calendar="UnitedStatesGovernmentBond",
        day_counter="Actual360",
        body=base,
    )


@pytest.fixture(autouse=True)
def _fresh_provenance() -> None:
    fx.reset_provenance()


# --------------------------------------------------------------------------- parse


def test_parse_defaults_and_explicit_fields() -> None:
    assert parse_fixings_source({"quote_id": " X.Y "}) == FixingsSource("X.Y")
    parsed = parse_fixings_source(
        {"kind": "series", "quote_id": "X", "unit": "percent", "lag_days": 1}
    )
    assert parsed == FixingsSource("X", "percent", 1)
    assert parsed.as_body() == {"kind": "series", "quote_id": "X", "unit": "percent", "lag_days": 1}


@pytest.mark.parametrize(
    ("raw", "field_name"),
    [
        ("X", "body.fixings_source"),
        ({"kind": "manual", "quote_id": "X"}, "body.fixings_source.kind"),
        ({"quote_id": ""}, "body.fixings_source.quote_id"),
        ({"quote_id": "X", "unit": "bp"}, "body.fixings_source.unit"),
        ({"quote_id": "X", "lag_days": -1}, "body.fixings_source.lag_days"),
        ({"quote_id": "X", "lag_days": True}, "body.fixings_source.lag_days"),
        ({"quote_id": "X", "extra": 1}, "body.fixings_source"),
    ],
)
def test_parse_refuses_malformed_sources(raw: object, field_name: str) -> None:
    with pytest.raises(FixingsSourceInvalidError) as excinfo:
        parse_fixings_source(raw)
    assert excinfo.value.status_code == 422
    assert excinfo.value.code == "fixings_source_invalid"
    assert excinfo.value.details[0]["field"] == field_name


# --------------------------------------------------------------------------- conversion


def test_units_decimal_kept_percent_divided() -> None:
    src = FixingsSource(SERIES)
    out, _ = to_fixings([_pt("2026-11-18", 0.0391), _pt("2026-11-19", 3.92, "percent")], src)
    assert [d for d, _ in out] == [date(2026, 11, 18), date(2026, 11, 19)]
    assert [v for _, v in out] == pytest.approx([0.0391, 0.0392])


def test_explicit_unit_wins_over_the_stored_one() -> None:
    out, _ = to_fixings([_pt("2026-11-19", 3.9)], FixingsSource(SERIES, unit="percent"))
    assert out[0][1] == pytest.approx(0.039)
    out, _ = to_fixings([_pt("2026-11-19", 3.9, "percent")], FixingsSource(SERIES, unit="decimal"))
    assert out == [(date(2026, 11, 19), 3.9)]


def test_a_series_not_stored_as_rates_needs_an_explicit_unit() -> None:
    with pytest.raises(FixingsSourceInvalidError) as excinfo:
        to_fixings([_pt("2026-11-19", 1234.5, "level")], FixingsSource(SERIES))
    assert "level" in excinfo.value.detail
    assert excinfo.value.details[0]["series_units"] == "level"


def test_lag_shifts_by_publication_days_and_weekends_are_left_out() -> None:
    points = [
        _pt("2026-11-13", 0.01),  # Friday
        _pt("2026-11-14", 0.02),  # Saturday (a publisher's stray weekend value)
        _pt("2026-11-16", 0.03),
        _pt("2026-11-17", 0.04),
    ]
    out, skipped = to_fixings(points, FixingsSource(SERIES))
    assert [d.isoformat() for d, _ in out] == ["2026-11-13", "2026-11-16", "2026-11-17"]
    assert skipped == 1
    lagged, _ = to_fixings(points, FixingsSource(SERIES, lag_days=1))
    # The value published on the next dated point is the fixing of the previous one.
    assert lagged == [(date(2026, 11, 13), 0.02), (date(2026, 11, 16), 0.04)]


# --------------------------------------------------------------------------- resolution


async def test_resolve_merges_series_with_manual_overrides_and_reads_the_window() -> None:
    reader = FakeReader(
        [_pt("2024-11-01", 0.05), _pt("2026-11-18", 0.0391), _pt("2026-11-19", 0.0392)]
    )
    index = _sofr(
        fixings=[{"date": "2026-11-19", "value": 0.04}, {"date": "2026-11-17", "value": 0.0390}]
    )
    resolved = await resolve_index_fixings(index, as_of=AS_OF, md_client=reader, days=30)
    assert reader.calls == [(SERIES, AS_OF - timedelta(days=30), AS_OF)]
    assert resolved.body["fixings"] == [
        {"date": "2026-11-17", "value": 0.0390},  # manual only
        {"date": "2026-11-18", "value": 0.0391},  # series
        {"date": "2026-11-19", "value": 0.04},  # manual overrides the series
    ]
    record = provenance_of(resolved)
    assert record is not None
    assert record["quote_id"] == SERIES
    assert (record["points"], record["first"], record["last"]) == (2, "2026-11-18", "2026-11-19")
    assert (record["manual_overrides"], record["manual_only"]) == (1, 1)
    assert record["sources"] == ["fred"]
    assert index.body.get("fixings_resolved") is None  # the input is not mutated

    idx = translate_index(resolved)
    assert [(f.date, f.value) for f in idx.fixings] == [
        ("2026-11-17", 0.0390),
        ("2026-11-18", 0.0391),
        ("2026-11-19", 0.04),
    ]


async def test_default_window_is_the_lookback_setting(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(fx, "lookback_days", lambda: 5)
    reader = FakeReader([])
    await resolve_index_fixings(_sofr(), as_of=AS_OF, md_client=reader)
    assert reader.calls == [(SERIES, date(2026, 11, 15), AS_OF)]


async def test_index_without_a_source_is_returned_as_is() -> None:
    plain = _sofr()
    del plain.body["fixings_source"]
    reader = FakeReader([_pt("2026-11-19", 0.04)])
    assert await resolve_index_fixings(plain, as_of=AS_OF, md_client=reader) is plain
    assert reader.calls == []


async def test_resolution_is_idempotent() -> None:
    reader = FakeReader([_pt("2026-11-19", 0.04)])
    once = await resolve_index_fixings(_sofr(), as_of=AS_OF, md_client=reader)
    twice = await resolve_index_fixings(once, as_of=AS_OF, md_client=reader)
    assert twice is once
    assert len(reader.calls) == 1


async def test_a_nested_portal_body_receives_the_merged_fixings() -> None:
    index = ResolvedIndex(
        id=uuid.uuid4(),
        name="My SOFR",
        kind="Overnight",
        currency="USD",
        calendar="UnitedStatesGovernmentBond",
        day_counter="Actual360",
        body={
            "fixings": [{"date": "2026-01-02", "value": 0.0}],  # outer: shadowed by the nested body
            "body": {
                "id": "SOFR",
                "fixing_days": 0,
                "fixings_source": {"quote_id": SERIES},
                "fixings": [{"date": "2026-11-18", "value": 0.05}],
            },
        },
    )
    resolved = await resolve_index_fixings(
        index,
        as_of=AS_OF,
        md_client=FakeReader([_pt("2026-11-18", 0.0391), _pt("2026-11-19", 0.0392)]),
    )
    dates = [(f.date, f.value) for f in translate_index(resolved).fixings]
    assert dates == [("2026-11-18", 0.05), ("2026-11-19", 0.0392)]


async def test_md_failure_is_the_usual_md_error() -> None:
    class Down:
        async def series_points(
            self, canonical_id: str, start: date, end: date
        ) -> list[SeriesPoint]:
            raise MdTransportError("connection refused")

    with pytest.raises(MdUnreachableError):
        await resolve_index_fixings(_sofr(), as_of=AS_OF, md_client=Down())


def test_translator_refuses_an_unresolved_series_index() -> None:
    with pytest.raises(CurveTranslationError) as excinfo:
        translate_index(_sofr())
    assert "fixings_source" in str(excinfo.value)


async def test_with_resolved_fixings_replaces_index_and_indices() -> None:
    @dataclass(frozen=True, slots=True)
    class Assembled:
        index: ResolvedIndex | None
        indices: tuple[ResolvedIndex, ...]
        other: int = 1

    plain = _sofr()
    del plain.body["fixings_source"]
    reader = FakeReader([_pt("2026-11-19", 0.04)])
    out = await with_resolved_fixings(
        Assembled(index=_sofr(), indices=(plain, _sofr())), as_of=AS_OF, md_client=reader
    )
    assert out.index is not None
    assert provenance_of(out.index) is not None
    assert out.indices[0] is plain
    assert provenance_of(out.indices[1]) is not None
    untouched = Assembled(index=None, indices=(plain,))
    assert await with_resolved_fixings(untouched, as_of=AS_OF, md_client=reader) is untouched


# --------------------------------------------------------------------------- errors


async def test_engine_missing_fixing_names_the_series_and_its_last_value() -> None:
    await resolve_index_fixings(
        _sofr(), as_of=AS_OF, md_client=FakeReader([_pt("2026-11-18", 0.0391)])
    )
    err = EngineMissingFixingError(
        index="SOFRON Actual/360", fixing_date="2026-11-19", engine_detail="Missing SOFRON fixing"
    )
    assert SERIES in err.detail
    assert "2026-11-18" in err.detail
    assert "2026-11-19" in err.detail
    assert err.details[0]["fixings_series"] == SERIES
    assert err.details[0]["series_last_date"] == "2026-11-18"


def test_engine_missing_fixing_without_a_series_is_unchanged() -> None:
    err = EngineMissingFixingError(index="EURIBOR6M", fixing_date="2026-11-18", engine_detail="x")
    assert "fixings_series" not in err.details[0]
    assert "``fixings``" in err.detail


async def test_swap_preflight_names_the_series_when_it_is_empty() -> None:
    index = await resolve_index_fixings(_sofr(), as_of=AS_OF, md_client=FakeReader([]))
    curve = ResolvedCurve(
        id=uuid.uuid4(),
        name="usd",
        currency="USD",
        reference_date=date(2026, 11, 20),
        points=[
            {
                "point_type": "DepositHelper",
                "point": {
                    "rate": 0.04,
                    "tenor": {"n": 1, "unit": "Years"},
                    "fixing_days": 0,
                    "calendar": "UnitedStatesGovernmentBond",
                    "business_day_convention": "ModifiedFollowing",
                    "day_counter": "Actual360",
                },
            }
        ],
        body={"day_counter": "Actual365Fixed", "interpolator": "LogLinear"},
    )
    resolved = ResolvedMarketData(as_of=AS_OF.isoformat(), curves=(curve,), quotes=(), index=index)
    trade = IrSwapTrade(
        swap={
            "notional": 1_000_000,
            "fixed_rate": 0.04,
            "swap_type": "Payer",
            "effective_date": "2026-01-15",
            "termination_date": "2028-01-15",
        }
    )
    with pytest.raises(EngineMissingFixingError) as excinfo:
        build_swap_ir_request([trade], resolved=resolved)
    assert SERIES in excinfo.value.details[0]["engine_detail"]


# --------------------------------------------------------------------------- snapshot client


async def test_snapshot_client_answers_only_from_frozen_fixings() -> None:
    pin = MarketPin(
        snapshot_id=str(uuid.uuid4()),
        name="EOD",
        as_of=AS_OF,
        item_count=1,
        fixings={
            SERIES: [
                (date(2026, 11, 18), 0.0391, "decimal_rate", "fred"),
                (date(2026, 11, 19), 0.0392, "decimal_rate", "fred"),
            ]
        },
    )
    client = SnapshotQuoteClient(pin)
    points = await client.series_points(SERIES, date(2026, 11, 19), AS_OF)
    assert [(p.as_of, p.value, p.units) for p in points] == [
        (date(2026, 11, 19), 0.0392, "decimal_rate")
    ]
    assert await client.series_points("OTHER", date(2000, 1, 1), AS_OF) == []
    resolved = await resolve_index_fixings(_sofr(), as_of=AS_OF, md_client=client)
    record = provenance_of(resolved)
    assert record is not None
    assert record["last"] == "2026-11-19"


# --------------------------------------------------------------------------- snapshots


def _index_item(quote_id: str | None, *, malformed: bool = False) -> Any:
    body: dict[str, Any] = {"id": "SOFR", "fixing_days": 0}
    if quote_id is not None:
        body["fixings_source"] = (
            {"kind": "other"} if malformed else {"kind": "series", "quote_id": quote_id}
        )
    return PinnedItem(
        kind="index",
        id=str(uuid.uuid4()),
        version=1,
        name="SOFR",
        payload={"name": "SOFR", "body": body},
    )


def test_a_fixings_source_is_not_a_quote_of_the_snapshot() -> None:
    item = _index_item(SERIES)
    _ids, quotes = references(item)
    assert quotes == set()
    assert fixing_series([item, _index_item(None), _index_item("X", malformed=True)]) == [SERIES]


async def test_freeze_fixings_reads_the_pricing_window(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(fx, "lookback_days", lambda: 10)
    reader = FakeReader([_pt("2026-11-09", 0.01), _pt("2026-11-10", 0.0391, None)])
    rows = await freeze_fixings(reader, [_index_item(SERIES), _index_item(SERIES)], AS_OF)  # type: ignore[arg-type]
    assert reader.calls == [(SERIES, date(2026, 11, 10), AS_OF)]  # one read per series
    assert rows == [
        {
            "canonical_id": SERIES,
            "fixing_date": date(2026, 11, 10),
            "value": 0.0391,
            "units": None,
            "source": "fred",
        }
    ]


async def test_derive_pin_reads_fixings_from_the_newer_snapshot(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    a = MarketPin(
        snapshot_id=str(uuid.uuid4()),
        name="A",
        as_of=date(2026, 11, 19),
        item_count=1,
        fixings={SERIES: [(date(2026, 11, 18), 0.0391, None, None)]},
    )
    b = MarketPin(
        snapshot_id=str(uuid.uuid4()),
        name="B",
        as_of=AS_OF,
        item_count=1,
        fixings={
            SERIES: [
                (date(2026, 11, 18), 0.0391, None, None),
                (date(2026, 11, 19), 0.0392, None, None),
            ]
        },
    )

    async def load(*, ro_engine: Any, owner_uid: str, snapshot_id: str) -> MarketPin:
        assert snapshot_id == b.snapshot_id
        return b

    monkeypatch.setattr(pins, "load_market_pin", load)
    rolled = await pins.derive_pin(None, "u", a, AS_OF, {"fixings_from": b.snapshot_id})  # type: ignore[arg-type]
    assert rolled.fixings == b.fixings
    assert rolled.fixings_reader is b.fixings_reader
    assert rolled.snapshot_id == a.snapshot_id
    plain = await pins.derive_pin(None, "u", a, AS_OF, None)  # type: ignore[arg-type]
    assert plain.fixings == a.fixings


# --------------------------------------------------------------------------- index writes


class _State:
    pass


class _App:
    def __init__(self) -> None:
        self.state = _State()


class _Request:
    def __init__(self) -> None:
        self.app = _App()


async def test_index_write_check_validates_shape_and_series(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    request = _Request()
    # No market-data engine configured: the shape is still checked.
    await index_checks.check_index_fixings_source(
        {"body": {"fixings_source": {"quote_id": "X"}}},
        request,  # type: ignore[arg-type]
    )
    with pytest.raises(FixingsSourceInvalidError):
        await index_checks.check_index_fixings_source(
            {"body": {"fixings_source": {"quote_id": "X", "unit": "bp"}}},
            request,  # type: ignore[arg-type]
        )

    class _Conn:
        async def __aenter__(self) -> _Conn:
            return self

        async def __aexit__(self, *exc: object) -> None:
            return None

    class _Engine:
        def connect(self) -> _Conn:
            return _Conn()

    known = {SERIES}

    async def get_series(conn: Any, canonical_id: str) -> dict[str, Any] | None:
        return {"canonical_id": canonical_id} if canonical_id in known else None

    monkeypatch.setattr(index_checks, "_md_engine", lambda _r: _Engine())
    monkeypatch.setattr(index_checks, "get_series", get_series)
    await index_checks.check_index_fixings_source(
        {"body": {"fixings_source": {"quote_id": SERIES}}},
        request,  # type: ignore[arg-type]
    )
    await index_checks.check_index_fixings_source({"name": "x"}, request)  # type: ignore[arg-type]
    with pytest.raises(FixingsSeriesNotFoundError) as excinfo:
        await index_checks.check_index_fixings_source(
            {"body": {"body": {"fixings_source": {"quote_id": "NOPE"}}}},
            request,  # type: ignore[arg-type]
        )
    assert excinfo.value.code == "fixings_series_not_found"
    assert excinfo.value.details == [{"field": "body.fixings_source.quote_id", "quote_id": "NOPE"}]


async def test_snapshot_fixings_reader_reads_each_series_once() -> None:
    class _Result:
        def all(self) -> list[tuple[Any, ...]]:
            return [(date(2026, 11, 19), 0.0392, "decimal_rate", "fred")]

    class _Conn:
        async def __aenter__(self) -> _Conn:
            return self

        async def __aexit__(self, *exc: object) -> None:
            return None

        async def execute(self, statement: Any, params: dict[str, Any]) -> _Result:
            reads.append(params["cid"])
            await asyncio.sleep(0)
            return _Result()

    class _Engine:
        def connect(self) -> _Conn:
            return _Conn()

    reads: list[str] = []
    reader = SnapshotFixingsReader(_Engine(), str(uuid.uuid4()))  # type: ignore[arg-type]
    pin = MarketPin(
        snapshot_id=reader.snapshot_id, name="EOD", as_of=AS_OF, item_count=1, fixings_reader=reader
    )
    client = SnapshotQuoteClient(pin)
    results = await asyncio.gather(
        *(client.series_points(SERIES, date(2026, 1, 1), AS_OF) for _ in range(20))
    )
    assert all([p.value for p in r] == [0.0392] for r in results)
    await client.series_points("OTHER", date(2026, 1, 1), AS_OF)
    assert reads == [SERIES, "OTHER"]  # one read per series, shared by concurrent prices


async def test_a_bundle_registers_the_index_and_its_fixings_once() -> None:
    """Many swaps in one engine request share one IndexDef (fixings sent once)."""

    reader = FakeReader(
        [_pt("2026-11-17", 0.0390), _pt("2026-11-18", 0.0391), _pt("2026-11-19", 0.0392)]
    )
    index = await resolve_index_fixings(_sofr(), as_of=AS_OF, md_client=reader)
    curve = ResolvedCurve(
        id=uuid.uuid4(),
        name="usd",
        currency="USD",
        reference_date=date(2026, 11, 20),
        points=[
            {
                "point_type": "DepositHelper",
                "point": {
                    "rate": 0.04,
                    "tenor": {"n": 1, "unit": "Years"},
                    "fixing_days": 0,
                    "calendar": "UnitedStatesGovernmentBond",
                    "business_day_convention": "ModifiedFollowing",
                    "day_counter": "Actual360",
                },
            }
        ],
        body={"day_counter": "Actual365Fixed", "interpolator": "LogLinear"},
    )
    resolved = ResolvedMarketData(as_of=AS_OF.isoformat(), curves=(curve,), quotes=(), index=index)
    trades = [
        IrSwapTrade(
            swap={
                "notional": 1_000_000,
                "fixed_rate": 0.04,
                "swap_type": "Payer",
                "effective_date": f"2026-0{m}-15",
                "termination_date": "2028-01-15",
                "fixed_leg": {"day_counter": "Thirty360", "schedule": {"frequency": "Annual"}},
            }
        )
        for m in range(1, 9)
    ]
    raw = build_swap_ir_request(trades, resolved=resolved)
    request = PriceOisSwapRequest.GetRootAs(raw, 0)
    assert request.SwapsLength() == 8
    rates = request.Pricing().Rates()
    assert rates.IndicesLength() == 1
    assert rates.Indices(0).FixingsLength() == 3


async def test_one_fixings_list_is_read_once_per_request(monkeypatch: pytest.MonkeyPatch) -> None:
    from quantra_orchestrator.pricing import _translator  # noqa: PLC0415

    calls: list[int] = []
    real = _translator._read_rate_fixings

    def counting(raw: list[Any]) -> Any:
        calls.append(len(raw))
        return real(raw)

    monkeypatch.setattr(_translator, "_read_rate_fixings", counting)
    days = ("2026-11-17", "2026-11-18", "2026-11-19")
    index = await resolve_index_fixings(
        _sofr(), as_of=AS_OF, md_client=FakeReader([_pt(d, 0.039) for d in days])
    )
    first = translate_index(index)
    for _ in range(4):
        again = translate_index(index)
        assert [(f.date, f.value) for f in again.fixings] == [
            (f.date, f.value) for f in first.fixings
        ]
    assert calls == [3]
    edited = index.model_copy(update={"body": {**index.body, "fixings": [*index.body["fixings"]]}})
    translate_index(edited)  # another list: read again
    assert calls == [3, 3]
