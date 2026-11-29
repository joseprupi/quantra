"""FRED series whose owners restrict reproduction are opt-in.

The default FRED config holds only series that may be stored and shown
freely; index levels, exchange volatility indices, index-provider spreads
and rating-agency yields sit in ``restricted.json``, read only with
``--include-restricted``.
"""

from __future__ import annotations

from quantra_md_ingester.canonical import parse_canonical_id
from quantra_md_ingester.connectors import FredSeriesSpec
from quantra_md_ingester.specs import (
    default_fred_config_paths,
    default_index_close_config_paths,
    load_fred_series,
    load_index_close_series,
)

_RESTRICTED: dict[str, str] = {
    "DJIA": "USD.EQ.INDEX.INDU.1D.LEVEL",
    "VXNCLS": "USD.VOL.EQ.VXNCLS.1D.LEVEL",
    "RVXCLS": "USD.VOL.EQ.RVXCLS.1D.LEVEL",
    "VXDCLS": "USD.VOL.EQ.VXDCLS.1D.LEVEL",
    "VIXCLS": "USD.VOL.EQ.VIXCLS.1D.LEVEL",
    "BAMLH0A0HYM2": "USD.CREDIT.OAS.BAMLH0A0HYM2.1D.SPREAD",
    "BAMLC0A0CM": "USD.CREDIT.OAS.BAMLC0A0CM.1D.SPREAD",
    "DBAA": "USD.CREDIT.CORP.DBAA.1D.YIELD",
    "BAA10Y": "USD.CREDIT.SPREAD.BAA10Y.10Y.SPREAD",
}


def _specs(*, include_restricted: bool) -> list[FredSeriesSpec]:
    return [
        s
        for p in default_fred_config_paths(include_restricted=include_restricted)
        for s in load_fred_series(p)
    ]


def test_default_fred_set_has_no_restricted_series() -> None:
    ids = {s.series_id for s in _specs(include_restricted=False)}
    assert ids.isdisjoint(_RESTRICTED)
    assert {"SP500", "NASDAQ100", "MOVE"}.isdisjoint(ids)


def test_restricted_config_maps_the_expected_series() -> None:
    (path,) = default_fred_config_paths(include_restricted=True)[1:]
    assert path.name == "restricted.json"
    specs = load_fred_series(path)
    assert {s.series_id: s.canonical_id for s in specs} == _RESTRICTED
    for spec in specs:
        assert spec.description
        assert parse_canonical_id(spec.canonical_id)["currency"] == "USD"


def test_no_canonical_id_is_owned_by_two_sources() -> None:
    fred = [s.canonical_id for s in _specs(include_restricted=True)]
    assert len(fred) == len(set(fred))
    closes = [
        s.canonical_id
        for p in default_index_close_config_paths()
        for s in load_index_close_series(p)
    ]
    # One owner per canonical id: SPX and NDX come only from index_closes.
    assert set(fred).isdisjoint(closes)
