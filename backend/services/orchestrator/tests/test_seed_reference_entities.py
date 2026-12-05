"""Hermetic tests for the real-data-only demo seeder.

``scripts/seed_reference_entities.py`` is a standalone script vendored into the
orchestrator image (run by the ``init-seed`` compose step); it lives in the
repo-root ``scripts/`` dir, outside any workspace member / testpath, so it is
loaded here by path via ``importlib``.

Covered:

* the seeder plants ONLY the two REAL MD-backed curves (GBP SONIA OIS + USD
  Treasury) and NO synthetic curve;
* it seeds the real SONIA/SOFR overnight index conventions;
* the two data-backed curve builders (markers, quote-id pillars, explicit
  conventions) and that they and the example curves translate under the
  strict pricing rules;
* the restatement of a data-backed curve seeded by an earlier version;
* that each real curve's ``local_id`` marker matches an ingester roll target,
  so ``roll-curve-dates`` advances its ``reference_date`` automatically.
"""

from __future__ import annotations

import importlib.util
import json
import sys
from datetime import date
from pathlib import Path
from typing import Any

import pytest

from quantra_common import commodity_examples
from quantra_md_ingester.roll import DEFAULT_ROLL_TARGETS
from quantra_orchestrator.pricing._translator import build_index_registry, translate_curve
from quantra_orchestrator.pricing.swap_ir.models import ResolvedCurve

_SEED_PATH = Path(__file__).resolve().parents[3] / "scripts" / "seed_reference_entities.py"

_spec = importlib.util.spec_from_file_location("seed_reference_entities", _SEED_PATH)
assert _spec is not None
assert _spec.loader is not None
seed = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(seed)


# --- fakes ----------------------------------------------------------------


class _FakeResp:
    def __init__(self, status_code: int = 200, payload: dict[str, Any] | None = None) -> None:
        self.status_code = status_code
        self._payload = payload if payload is not None else {"items": []}
        self.text = ""

    def json(self) -> dict[str, Any]:
        return self._payload

    def raise_for_status(self) -> None:
        return None


class _RecordingClient:
    """Minimal async httpx stand-in: GET returns empty lists, POST records."""

    def __init__(self) -> None:
        self.posted: list[tuple[str, dict[str, Any]]] = []
        self.headers: list[dict[str, str]] = []
        self._n = 0

    async def get(self, path: str, params: dict[str, Any] | None = None) -> _FakeResp:
        return _FakeResp(200, {"items": []})

    async def post(
        self,
        path: str,
        json: dict[str, Any] | None = None,
        headers: dict[str, str] | None = None,
    ) -> _FakeResp:
        self.posted.append((path, json or {}))
        self.headers.append(dict(headers or {}))
        self._n += 1
        return _FakeResp(201, {"id": f"uuid-{self._n}"})


_GBP_NAME = "GBP SONIA OIS (BoE, daily public)"
_UST_NAME = "USD Treasury (public, daily)"


# --- USD Treasury real-curve builder --------------------------------------


def test_usd_treasury_curve_builder() -> None:
    curve = seed._usd_treasury_demo_curve()
    assert curve["name"] == _UST_NAME
    assert curve["currency"] == "USD"
    assert curve["body"]["local_id"] == "md-usd-treasury"

    quote_ids = [p["point"]["quote_id"] for p in curve["points"]]
    # Every pillar is quote-id referenced into the real UST par-yield strip.
    assert quote_ids, "expected quote-referenced pillars"
    assert all(q.startswith("USD.RATES.UST.OFFICIAL.") for q in quote_ids)
    assert all(q.endswith(".YIELD") for q in quote_ids)
    # Bills (<=6M) as Act/365F deposits; notes and bonds (>=1Y) as par helpers
    # with a semiannual Act/Act fixed leg on a telescoping 6M leg.
    kinds = {p["point_type"] for p in curve["points"]}
    assert kinds == {"DepositHelper", "SwapHelper"}
    for point in curve["points"]:
        inner = point["point"]
        assert inner["calendar"] == "UnitedStatesGovernmentBond"
        if point["point_type"] == "DepositHelper":
            assert inner["day_counter"] == "Actual365Fixed"
            assert inner["fixing_days"] == 1
        else:
            assert inner["sw_fixed_leg_frequency"] == "Semiannual"
            assert inner["sw_fixed_leg_day_counter"] == "ActualActualBond"
            assert inner["float_index"] == {"id": seed.UST_PAR_HELPER_INDEX}
    assert "USD.RATES.UST.OFFICIAL.3Y.YIELD" in quote_ids


def test_gbp_sonia_curve_is_ois_on_sonia() -> None:
    curve = seed._gbp_ois_demo_curve()
    assert curve["body"]["local_id"] == "md-gbp-boe-ois"
    assert {p["point_type"] for p in curve["points"]} == {"OISHelper"}
    for point in curve["points"]:
        inner = point["point"]
        assert inner["overnight_index"] == {"id": "SONIA"}
        assert inner["settlement_days"] == 0
        assert inner["payment_lag"] == 0
        assert inner["calendar"] == "UnitedKingdom"
        assert inner["fixed_leg_frequency"] == "Annual"
        assert inner["quote_id"].endswith(".PAR")
    tenors = [(p["point"]["tenor_number"], p["point"]["tenor_time_unit"]) for p in curve["points"]]
    assert tenors[0] == (6, "Months")
    assert tenors[-1] == (25, "Years")


def _translate(curve: dict[str, Any], quotes: dict[str, float]) -> Any:
    resolved = ResolvedCurve(
        name=curve["name"],
        currency=curve["currency"],
        day_counter=curve["day_counter"],
        reference_date=date.fromisoformat(curve["reference_date"]),
        points=curve["points"],
        body=curve["body"],
    )
    missing: list[str] = []
    ts = translate_curve(
        resolved, quotes, default_reference_date=curve["reference_date"], missing_quotes=missing
    )
    assert missing == []
    return ts, build_index_registry([resolved])


@pytest.mark.parametrize(
    "builder", ["_gbp_ois_demo_curve", "_usd_treasury_demo_curve"], ids=["gbp", "usd"]
)
def test_public_curves_translate_under_strict_rules(builder: str) -> None:
    """Every helper states its conventions and its index; nothing is defaulted silently."""

    curve = getattr(seed, builder)()
    quotes = {p["point"]["quote_id"]: 0.04 for p in curve["points"]}
    ts, indices = _translate(curve, quotes)
    assert len(ts.points) == len(curve["points"])
    assert len(indices) == 1  # SONIA, or the 6M index of the par helpers


def test_example_curves_translate_under_strict_rules() -> None:
    for key, curve in seed.example_curves().items():
        if key == "eur_hicp":  # an inflation curve, translated by the inflation path
            continue
        ts, _ = _translate(curve, {})
        assert len(ts.points) == len(curve["points"]), key


def _stored(curve: dict[str, Any], points: list[dict[str, Any]]) -> dict[str, Any]:
    return {"id": "c-1", "name": curve["name"], "points": points, "body": dict(curve["body"])}


def test_curve_seeded_without_index_is_flagged_for_upgrade() -> None:
    curve = seed._usd_treasury_demo_curve()
    legacy = [
        {
            "point_type": "SwapHelper",
            "point": {"tenor_number": 2, "tenor_time_unit": "Years", "quote_id": "X"},
        }
    ]
    assert seed._is_unpriceable_seed(_stored(curve, legacy), curve)
    assert not seed._is_unpriceable_seed(_stored(curve, curve["points"]), curve)
    # Never touches a curve without the seed's marker (a user's own curve).
    other = _stored(curve, legacy)
    other["body"]["local_id"] = "my-curve"
    assert not seed._is_unpriceable_seed(other, curve)


async def test_seed_curves_restates_a_legacy_seeded_curve() -> None:
    curve = seed._gbp_ois_demo_curve()
    legacy = {
        **_stored(curve, [{"point_type": "SwapHelper", "point": {"quote_id": "X"}}]),
        "body": {**curve["body"], "description": "old", "seed_extra": 1},
    }
    current = {**_stored(seed._usd_treasury_demo_curve(), []), "id": "c-2"}
    current["points"] = seed._usd_treasury_demo_curve()["points"]

    class _Client(_RecordingClient):
        def __init__(self) -> None:
            super().__init__()
            self.patched: list[tuple[str, dict[str, Any], dict[str, str]]] = []

        async def get(self, path: str, params: dict[str, Any] | None = None) -> _FakeResp:
            return _FakeResp(200, {"items": [legacy, current]})

        async def patch(
            self, path: str, json: dict[str, Any], headers: dict[str, str]
        ) -> _FakeResp:
            self.patched.append((path, json, headers))
            return _FakeResp(200, {})

    client = _Client()
    seeder = seed.Seeder(client, boe_data=True)
    await seeder.seed_curves()
    assert client.posted == []
    assert len(client.patched) == 1
    path, body, headers = client.patched[0]
    assert path == "/v1/curves/c-1"
    assert body["points"] == curve["points"]
    assert body["body"]["seed_extra"] == 1  # other body keys kept
    assert body["body"]["description"] == curve["body"]["description"]
    assert headers == {"X-Change-Reason": seed.UPGRADE_CHANGE_REASON}
    assert seeder.skipped == [f"curve:{_UST_NAME}"]


def test_real_curves_markers_match_roll_targets() -> None:
    """Each seeded real curve's marker must be a real roll target so it advances."""

    for builder in (seed._gbp_ois_demo_curve, seed._usd_treasury_demo_curve):
        curve = builder()
        local_id = curve["body"]["local_id"]
        match = next((t for t in DEFAULT_ROLL_TARGETS if t.curve_local_id == local_id), None)
        assert match is not None, f"no roll target for {local_id}"
        for point in curve["points"]:
            assert point["point"]["quote_id"].startswith(match.series_prefix)


# --- seeder: real-data-only ------------------------------------------------


async def test_seed_curves_seeds_only_real_curves() -> None:
    client = _RecordingClient()
    seeder = seed.Seeder(client, boe_data=True)
    await seeder.seed_curves()

    names = [payload["name"] for _path, payload in client.posted]
    # EXACTLY the two real MD-backed curves — no synthetic curve.
    assert names == [_GBP_NAME, _UST_NAME]
    assert not any("SOFR Discount" in n or "IRS (MD quotes" in n or "ESTR" in n for n in names)
    # Every create carries the seed's change reason (what the roll job registers).
    assert client.headers == [seed.SEED_HEADERS, seed.SEED_HEADERS]


async def test_seed_curves_without_boe_data_seeds_the_treasury_curve_only() -> None:
    client = _RecordingClient()
    seeder = seed.Seeder(client, boe_data=False)
    await seeder.seed_curves()

    assert [payload["name"] for _path, payload in client.posted] == [_UST_NAME]
    assert seeder.skipped == [f"curve:{_GBP_NAME} (Bank of England data off)"]


def test_boe_switch_follows_the_environment(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("QUANTRA_BOE_DATA", raising=False)
    assert seed.Seeder(_RecordingClient()).boe_data is False
    monkeypatch.setenv("QUANTRA_BOE_DATA", "1")
    assert seed.Seeder(_RecordingClient()).boe_data is True


@pytest.mark.parametrize("boe_data", [True, False])
async def test_sonia_fixings_source_needs_boe_data(boe_data: bool) -> None:
    client = _RecordingClient()
    seeder = seed.Seeder(client, boe_data=boe_data)
    await seeder.seed_indices(list(seed._REAL_INDICES))

    sonia = next(p for path, p in client.posted if path == "/v1/indices" and p["name"] == "SONIA")
    assert ("fixings_source" in sonia["body"]) is boe_data
    skipped_series = "series:GBP.RATES.BOE.SONIA.1D.RATE (Bank of England data off)"
    assert (skipped_series in seeder.skipped) is not boe_data


async def test_seed_indices_seeds_real_overnight_conventions() -> None:
    client = _RecordingClient()
    seeder = seed.Seeder(client)
    await seeder.seed_indices(list(seed._REAL_INDICES))

    posted = [(path, payload) for path, payload in client.posted]
    assert all(path == "/v1/indices" for path, _ in posted)
    names = {payload["name"] for _path, payload in posted}
    assert names == {"SONIA", "SOFR"}
    # Real overnight conventions, mapped to the DB's Overnight kind.
    assert all(payload["kind"] == "Overnight" for _path, payload in posted)


def test_real_indices_are_only_sonia_sofr() -> None:
    ids = {idx["id"] for idx in seed._REAL_INDICES}
    assert ids == {"SONIA", "SOFR"}


# --- seeder: demo examples (opt-in) ----------------------------------------


class _StatefulClient:
    """Fake orchestrator CRUD: POST stores by name (409 on dup), GET lists, PATCH merges."""

    def __init__(self) -> None:
        self.rows: dict[str, list[dict[str, Any]]] = {}
        self.posted: list[tuple[str, dict[str, Any]]] = []
        self.patched: list[tuple[str, dict[str, Any], dict[str, str]]] = []
        self.md_posted: list[tuple[str, dict[str, Any]]] = []
        self.series: list[dict[str, Any]] = []
        self.order: list[str] = []
        self.portfolio_posted: list[tuple[str, dict[str, Any]]] = []
        self.positions: dict[str, list[dict[str, Any]]] = {}
        self._n = 0

    def _new_id(self) -> str:
        self._n += 1
        return f"00000000-0000-0000-0000-{self._n:012d}"

    async def get(self, path: str, params: dict[str, Any] | None = None) -> _FakeResp:
        if path in self.positions or path.endswith("/positions"):
            return _FakeResp(200, {"items": list(self.positions.get(path, []))})
        if path in self.rows or params is not None:
            return _FakeResp(200, {"items": list(self.rows.get(path, []))})
        base, _, entity_id = path.rpartition("/")
        row = next((r for r in self.rows.get(base, []) if r["id"] == entity_id), None)
        return _FakeResp(200, row) if row is not None else _FakeResp(404, {})

    async def post(  # noqa: PLR0911 -- one branch per fake route
        self,
        path: str,
        json: dict[str, Any] | None = None,
        headers: dict[str, str] | None = None,
    ) -> _FakeResp:
        payload = dict(json or {})
        self.order.append(path)
        if path == "/v1/market-data/import":
            self.md_posted.append((path, payload))
            quotes = list(payload.get("quotes") or [])
            return _FakeResp(200, {"imported": len(quotes), "skipped": 0, "errors": []})
        if path == "/v1/market-data/series":
            if any(r["canonical_id"] == payload["canonical_id"] for r in self.series):
                return _FakeResp(409, {})
            self.series.append(payload)
            self.md_posted.append((path, payload))
            return _FakeResp(201, payload)
        if path.startswith("/v1/books/") and path.endswith("/positions"):
            # Portfolio routes are recorded apart from ``posted`` (no name / marker).
            self.portfolio_posted.append((path, payload))
            made = [{"id": self._new_id(), **p} for p in payload["positions"]]
            self.positions.setdefault(path, []).extend(made)
            return _FakeResp(201, {"items": made})
        if any(r["name"] == payload["name"] for r in self.rows.get(path, [])):
            return _FakeResp(409, {})
        row = {"id": self._new_id(), **payload}
        if path in {"/v1/books", "/v1/market-snapshots"}:
            self.portfolio_posted.append((path, payload))
            self.rows.setdefault(path, []).append(row)
            return _FakeResp(201, row)
        self.rows.setdefault(path, []).append(row)
        self.posted.append((path, payload))
        return _FakeResp(201, row)

    async def patch(
        self, path: str, json: dict[str, Any] | None = None, headers: dict[str, str] | None = None
    ) -> _FakeResp:
        self.patched.append((path, dict(json or {}), dict(headers or {})))
        base, _, entity_id = path.rpartition("/")
        for row in self.rows.get(base, []):
            if row["id"] == entity_id:
                row.update(dict(json or {}))
        return _FakeResp(200, {})


def seed_commodity_example_data() -> dict[str, Any]:
    from importlib import resources  # noqa: PLC0415

    text = resources.files("quantra_orchestrator.commodities").joinpath("examples.json")
    return dict(json.loads(text.read_text(encoding="utf-8")))


async def test_commodity_examples_are_seeded_unmarked_and_linked() -> None:
    client = _StatefulClient()
    await seed.Seeder(client).seed_examples()
    posted = {
        path: [p for q, p in client.posted if q == path and "(rolling)" not in p["name"]]
        for path, _ in client.posted
    }
    rolling = [p for _q, p in client.posted if "(rolling)" in p["name"]]
    # The example books' rolling commodity market: one curve, three swaps,
    # no marker (rolled by their creation reason), discounted on the example
    # USD SOFR curve.
    assert sorted(p["name"] for p in rolling) == sorted(
        [commodity_examples.CURVE_NAME, *(r[0] for r in commodity_examples.SWAP_RECIPES)]
    )
    for payload in rolling:
        assert seed.SEED_MARKER_KEY not in json.dumps(payload)
    # 5 outright curves + 2 basis curves (engine .3) + SYN_AVG, SYN_CL built from
    # averages and a SYN_BAS spread curve (engine .4); 2 spot prices (one built
    # from average quotes) + 3 of engine .4 (own holidays, a base and a basis
    # spot); 3 swaps + one on each .3 example + six on the .4 examples.
    assert len(posted["/v1/commodity-curves"]) == 10
    assert len(posted["/v1/commodity-spot-prices"]) == 5
    swaps = posted["/v1/commodity-swaps"]
    assert len(swaps) == 12
    ids = {r["name"]: r["id"] for rows in client.rows.values() for r in rows}
    for path in ("/v1/commodity-curves", "/v1/commodity-spot-prices", "/v1/commodity-swaps"):
        for payload in posted[path]:
            assert payload["name"].startswith("Example · ")
            assert seed.SEED_MARKER_KEY not in json.dumps(payload)  # dated: never rolled
            assert "@" not in json.dumps(payload)  # every reference resolved to an id
    leg = swaps[0]["leg2"]
    assert (
        leg["price"]["commodity_curve_id"]
        == ids["Example · SYN_CL futures, fully quoted with fixings"]
    )
    # The basis curves name the SYN_CL curve, seeded before them.
    names = [p["name"] for p in posted["/v1/commodity-curves"]]
    syn_cl = "Example · SYN_CL futures, fully quoted with fixings"
    basis_curves = [p for p in posted["/v1/commodity-curves"] if p.get("basis")]
    assert len(basis_curves) == 3
    for curve in basis_curves:
        assert curve["basis"]["base_commodity_curve_id"] == ids[syn_cl]
        assert names.index(curve["name"]) > names.index(syn_cl)
    # Engine .4: the spread quote versus the base, the spot basis by date, common
    # pricing and one price per period.
    spread = next(p for p in basis_curves if "spread" in p["name"])
    assert spread["average_quotes"][0]["versus_base"] is True
    assert spread["average_quotes"][0]["base_nearby"] == 1
    loc = next(p for p in posted["/v1/commodity-spot-prices"] if p.get("basis"))
    base = next(p for p in posted["/v1/commodity-spot-prices"] if "base of" in p["name"])
    assert loc["basis"]["base_commodity_spot_price_id"] == ids[base["name"]]
    assert loc["basis"]["quotes"][0] == {"date": "2026-11-30", "value": 0.4}
    assert [s.get("common_pricing", False) for s in swaps].count(True) == 1
    one_price = next(s for s in swaps if "one price per period" in s["name"])
    assert one_price["leg2"]["price"]["observation"] == "OnePricePerPeriod"
    assert "nearby" not in one_price["leg2"]["price"]
    built = next(
        p
        for p in posted["/v1/commodity-spot-prices"]
        if p.get("average_quotes") and not p.get("basis")
    )
    assert [("price" in pt) for pt in built["points"]] == [True, False, False, False, False]
    assert all("nearby" not in q for q in built["average_quotes"])
    quarter = next(p for p in posted["/v1/commodity-curves"] if "SYN_Q" in p["name"])
    assert (
        quarter["average_quotes"][2]["discount_curve_id"]
        == ids["Example · USD OIS synthetic DFs 2026-11-13 (quarter quote)"]
    )


async def test_commodity_example_series_are_seeded_before_the_linked_curves() -> None:
    client = _StatefulClient()
    await seed.Seeder(client, boe_data=True).seed_examples()
    paths = client.order
    posted_series = [p for q, p in client.md_posted if q == "/v1/market-data/series"]
    # The index fixings series come first (the example books' indices name them).
    fixing_ids = [s["canonical_id"] for s in seed.FIXING_SERIES]
    assert [s["canonical_id"] for s in posted_series[: len(fixing_ids)]] == fixing_ids
    series = posted_series[len(fixing_ids) :]
    assert len(series) == 26
    assert all(s["asset_class"] == "COMMOD" and s["units"] == "price" for s in series)
    ((_, imported),) = [(q, p) for q, p in client.md_posted if q == "/v1/market-data/import"]
    assert len(imported["quotes"]) == 26
    assert {q["as_of"] for q in imported["quotes"]} == {"2026-11-13"}
    assert {q["source"] for q in imported["quotes"]} == {"synthetic"}
    assert paths.index("/v1/market-data/import") < paths.index("/v1/commodity-curves")
    curves = {p["name"]: p for q, p in client.posted if q == "/v1/commodity-curves"}
    full = curves["Example · SYN_CL futures, fully quoted with fixings"]
    priced = [m for m in full["contract"]["months"] if "price" in m or "quote_id" in m]
    assert priced
    assert all("quote_id" in m and "price" not in m for m in priced)
    fragile = curves["Example · SYN_CL monthly-average strip rounded to the cent (fragile)"]
    assert [q.get("quote_id") for q in fragile["average_quotes"]].count(None) == 10
    assert fragile["average_quotes"][1]["quote_id"] == "USD.COMMOD.SYN_CL.AVG.2027-01.PRICE"
    gas = curves["Example · SYN_GAS months, quarters and a calendar year"]
    assert gas["rule"] == "Smooth"
    assert [q["quote_id"] for q in gas["average_quotes"]] == [
        f"USD.COMMOD.SYN_GAS.AVG.{p}.PRICE"
        for p in ("2027Q2", "2027Q3", "2027Q4", "2028Q1", "2028Q2", "2028Q3", "2028")
    ]
    assert sum(1 for m in gas["contract"]["months"] if "quote_id" in m) == 4
    assert all("price" not in m for m in gas["contract"]["months"])
    typed = [curves[n] for n in curves if "SYN_Q " in n or "gaps" in n]
    assert "quote_id" not in json.dumps(typed)
    # Every linked id names a seeded series; a re-run creates nothing and imports nothing.
    seeded_ids = {s["canonical_id"] for s in series}
    assert {m["quote_id"] for m in priced} <= seeded_ids
    before = (len(client.posted), len(client.md_posted))
    await seed.Seeder(client).seed_examples()
    assert (len(client.posted), len(client.md_posted)) == before


async def test_existing_typed_example_is_moved_to_links_by_one_patch() -> None:
    data = seed_commodity_example_data()
    series = {s["canonical_id"]: s["value"] for s in data["market_data_series"]["series"]}
    typed = json.loads(json.dumps(data["commodity_curves"]["syn_cl_full"]))
    for month in typed["contract"]["months"]:
        cid = month.pop("quote_id", None)
        if cid is not None:
            month["price"] = series[cid]
    typed["contract"]["months"][3]["price"] = 99.0  # edited by the user: stays typed
    client = _StatefulClient()
    client.rows["/v1/commodity-curves"] = [{"id": "c-1", **typed}]
    await seed.Seeder(client).seed_examples()
    ((path, body, headers),) = [p for p in client.patched if p[0].startswith("/v1/commodity")]
    assert path == "/v1/commodity-curves/c-1"
    assert headers["X-Change-Reason"] == seed.COMMODITY_LINK_CHANGE_REASON
    months = body["contract"]["months"]
    assert months[3] == {**typed["contract"]["months"][3], "price": 99.0}
    assert months[1]["quote_id"] == "USD.COMMOD.SYN_CL.FUT.2026-12.PRICE"
    assert "price" not in months[1]
    assert months[0].get("quote_id") is None


async def test_examples_are_all_marked_and_one_trade_per_product() -> None:
    client = _StatefulClient()
    await seed.Seeder(client).seed_examples()

    trade_paths = {
        "/v1/swaps/ir",
        "/v1/swaptions",
        "/v1/bonds/fixed",
        "/v1/bonds/floating",
        "/v1/cds",
        "/v1/equity-options",
        "/v1/swaps/inflation",
    }
    posted_paths = {path for path, _ in client.posted}
    assert trade_paths <= posted_paths
    commodity_paths = {"/v1/commodity-curves", "/v1/commodity-spot-prices", "/v1/commodity-swaps"}
    commodity_names = {c["name"] for c in seed_commodity_example_data()["discount_curves"].values()}
    for path, payload in client.posted:
        if path == "/v1/indices" and payload["name"] in {"ESTR", "EURIBOR_6M"}:
            continue  # plain conventions: no dates, never rolled
        if path in commodity_paths or payload["name"] in commodity_names:
            continue  # dated commodity examples: never rolled (test below)
        container: dict[str, Any] = (
            payload.get("request") or payload.get("payload") or payload.get("body") or {}
        )
        assert container[seed.SEED_MARKER_KEY]["anchor"] == seed.EXAMPLE_ANCHOR.isoformat(), (
            path,
            payload["name"],
        )
        if container.get("__wrapper__") is True:
            # portal Save row: row name = its local id, display name inside
            assert payload["name"] == container["local_id"]
            assert container["name"].startswith("Example · ")
        else:
            assert payload["name"].startswith("Example · ") or path == "/v1/indices"


async def test_every_example_trade_gets_one_portal_row_priced_by_reference() -> None:
    client = _StatefulClient()
    ids = await seed.Seeder(client).seed_examples()

    trades = {
        p["name"]: (path, ids[f"trade:{p['name']}"])
        for path, p in client.posted
        if p["name"].startswith("Example · ") and f"trade:{p['name']}" in ids
    }
    rows = [
        (path, p)
        for path, p in client.posted
        if (p.get("request") or {}).get("__wrapper__") is True
    ]
    assert len(trades) == 7
    assert len(rows) == 7
    assert len({p["name"] for _path, p in rows}) == 7
    for path, payload in rows:
        req = payload["request"]
        trade_path, trade_id = trades[req["name"]]
        assert path == trade_path  # same table as the trade
        assert req["appId"] == trade_id
        graph = req["appGraph"]
        # the root id prices by reference; shared reference ids stay empty so a
        # visitor's re-save never PATCHes the shared example curve set / index
        root = {k: v for k, v in graph.items() if k.endswith("Id") and v}
        assert list(root.values()) == [trade_id]
        assert graph["curveIds"] == {}
    swap_row = next(p for path, p in rows if path == "/v1/swaps/ir")["request"]
    form = swap_row["request"]
    assert form["pricing"]["as_of_date"] == seed.EXAMPLE_ANCHOR.isoformat()
    leg = form["swaps"][0]["vanilla_swap"]["fixed_leg"]
    assert leg["schedule"]["effective_date"] == "2025-01-22"
    assert leg["rate"] == 0.025
    bond_row = next(p for path, p in rows if path == "/v1/bonds/fixed")["request"]
    assert bond_row["issueDate"] == "2025-01-22"  # flat bond form record
    assert bond_row["discountCurveId"] == ids["usd_disc"]


async def test_portal_rows_join_an_already_rolled_trade_at_its_date() -> None:
    client = _StatefulClient()
    seeder = seed.Seeder(client)
    ids = await seeder.seed_examples()
    # simulate: the trades were rolled to 2026-11-11, then the rows got lost
    for path in list(client.rows):
        kept = []
        for row in client.rows[path]:
            req = row.get("request") or {}
            if req.get("__wrapper__") is True:
                continue
            if seed.SEED_MARKER_KEY in req:
                row["request"] = seed.roll_json(req, seed.EXAMPLE_ANCHOR, date(2026, 11, 11))
            kept.append(row)
        client.rows[path] = kept
    client.posted.clear()
    await seeder.seed_portal_rows(ids, seed.example_trades(ids))
    swap_row = next(p for path, p in client.posted if path == "/v1/swaps/ir")["request"]
    assert swap_row[seed.SEED_MARKER_KEY]["anchor"] == "2026-11-11"
    form = swap_row["request"]
    assert form["pricing"]["as_of_date"] == "2026-11-11"
    assert form["pricing"]["curves"][0]["reference_date"] == "2026-11-11"
    trade = next(r for r in client.rows["/v1/swaps/ir"] if r["id"] == swap_row["appId"])
    sched = form["swaps"][0]["vanilla_swap"]["fixed_leg"]["schedule"]
    assert sched["effective_date"] == trade["request"]["effective_date"]
    assert sched["termination_date"] == trade["request"]["termination_date"]


async def test_example_trades_start_after_anchor_and_have_whole_tenors() -> None:
    client = _StatefulClient()
    await seed.Seeder(client).seed_examples()

    anchor = seed.EXAMPLE_ANCHOR
    for path, payload in client.posted:
        req = payload.get("request") or {}
        starts = [req.get("effective_date"), req.get("issue_date")]
        starts += [(req.get("schedule") or {}).get("effective_date")]
        for swap in req.get("swaps") or []:
            starts.append(swap["zero_coupon_inflation_swap"]["start_date"])
        for start in filter(None, starts):
            # fixings-free by construction: every coupon period starts after the anchor
            assert date.fromisoformat(start) >= anchor, (path, start)
    swap = next(p for path, p in client.posted if path == "/v1/swaps/ir")["request"]
    assert swap["effective_date"] == "2025-01-22"
    assert swap["termination_date"] == "2030-01-22"


async def test_examples_are_idempotent_by_name() -> None:
    client = _StatefulClient()
    first = await seed.Seeder(client).seed_examples()
    count = len(client.posted)
    second = await seed.Seeder(client).seed_examples()
    assert len(client.posted) == count  # nothing new
    assert first == second  # same ids reused for the graph


async def test_portfolio_examples_hold_the_trade_record_rows() -> None:
    client = _StatefulClient()
    ids = await seed.Seeder(client).seed_examples()

    books = {b["name"]: b for b in client.rows["/v1/books"]}
    desk = books["Example · Rates desk"]
    assert desk["parent_book_id"] is None
    assert desk["currency"] == "EUR"
    assert books["Example · EUR"]["parent_book_id"] == desk["id"]
    assert books["Example · Commodities"]["parent_book_id"] == desk["id"]
    assert books["Example · Commodities"]["currency"] == "USD"

    held = client.positions[f"/v1/books/{books['Example · EUR']['id']}/positions"]
    assert len(held) == 7
    wrappers = {
        r["id"]: r["request"]["appId"]
        for rows in client.rows.values()
        for r in rows
        if isinstance(r.get("request"), dict) and r["request"].get("__wrapper__") is True
    }
    # Every position names the portal record row, which points at an example trade.
    trade_ids = {v for k, v in ids.items() if k.startswith("trade:")}
    assert {wrappers[p["trade_id"]] for p in held} == trade_ids
    commodity = client.positions[f"/v1/books/{books['Example · Commodities']['id']}/positions"]
    assert {p["product_kind"] for p in commodity} == {"commodity_swaps"}
    # The rolling swaps (the dated engine examples stay out of the books).
    assert len(commodity) == len(commodity_examples.SWAP_RECIPES)

    snaps = client.rows["/v1/market-snapshots"]
    assert [s["name"] for s in snaps] == [f"Example · EOD {seed.EXAMPLE_ANCHOR.isoformat()}"]
    assert snaps[0]["scope"] == "all"

    count = len(client.portfolio_posted)
    await seed.Seeder(client).seed_examples()
    assert len(client.portfolio_posted) == count  # idempotent


async def test_examples_off_by_default(monkeypatch: Any) -> None:
    monkeypatch.delenv("QUANTRA_SEED_EXAMPLES", raising=False)
    assert seed._parse_args([]).examples is False
    monkeypatch.setenv("QUANTRA_SEED_EXAMPLES", "1")
    assert seed._parse_args([]).examples is True


async def test_adopt_marks_existing_curve_at_its_own_date() -> None:
    client = _StatefulClient()
    client.rows["/v1/curves"] = [
        {"id": "c-1", "name": "EUR SABR example disc", "reference_date": "2026-07-29", "body": {}}
    ]
    client.rows["/v1/swaps/ir"] = [
        {"id": "s-1", "name": "Old swap", "request": {"x": 1}},
        {"id": "w-1", "name": "Old swap row", "request": {"__wrapper__": True, "appId": "s-1"}},
        {"id": "w-2", "name": "Other", "request": {"__wrapper__": True, "appId": "zzz"}},
    ]
    seeder = seed.Seeder(client)
    await seeder.adopt(["curves:EUR SABR example disc", "swaps_ir:Old swap@2026-02-09"])

    (cpath, cjson, cheaders), (spath, sjson, _), (wpath, wjson, _) = client.patched
    assert cpath == "/v1/curves/c-1"
    assert cjson["body"][seed.SEED_MARKER_KEY]["anchor"] == "2026-07-29"
    assert "adopted" in cheaders["X-Change-Reason"]
    assert spath == "/v1/swaps/ir/s-1"
    assert sjson["request"] == {
        "x": 1,
        seed.SEED_MARKER_KEY: {"set": "demo", "anchor": "2026-02-09"},
    }
    # The portal row pointing at the adopted trade rolls with it; others do not.
    assert wpath == "/v1/swaps/ir/w-1"
    assert wjson["request"][seed.SEED_MARKER_KEY]["anchor"] == "2026-02-09"
    assert len(client.patched) == 3


async def test_adopt_trade_also_adopts_the_curves_it_prices_on() -> None:
    client = _StatefulClient()
    client.rows["/v1/curves"] = [
        {"id": "c-d", "name": "disc", "reference_date": "2026-07-29", "body": {}},
        {"id": "c-f", "name": "fwd", "reference_date": "2026-07-29", "body": {}},
        {
            "id": "c-x",
            "name": "already",
            "reference_date": "2026-03-01",
            "body": {seed.SEED_MARKER_KEY: {"set": "demo", "anchor": "2026-03-01"}},
        },
    ]
    client.rows["/v1/curve-sets"] = [
        {
            "id": "cs-1",
            "name": "set",
            "body": {
                "curve_refs": [
                    {"curve_id": "c-d", "role": "discount"},
                    {"curve_id": "c-f", "role": "forward"},
                ]
            },
        },
    ]
    client.rows["/v1/swaps/ir"] = [
        {
            "id": "s-1",
            "name": "Old swap",
            "request": {"pricing": {"curve_set_id": "cs-1", "discount_curve_id": "c-x"}},
        },
    ]
    await seed.Seeder(client).adopt(["swaps_ir:Old swap@2026-02-09"])

    marked = {path: body for path, body, _h in client.patched}
    assert marked["/v1/swaps/ir/s-1"]["request"][seed.SEED_MARKER_KEY]["anchor"] == "2026-02-09"
    # each curve at ITS own date, so the roll lands both on the same business day
    assert marked["/v1/curves/c-d"]["body"][seed.SEED_MARKER_KEY]["anchor"] == "2026-07-29"
    assert marked["/v1/curves/c-f"]["body"][seed.SEED_MARKER_KEY]["anchor"] == "2026-07-29"
    assert "/v1/curves/c-x" not in marked  # already rolling: untouched


async def test_adopt_trade_takes_its_date_from_the_save_row() -> None:
    client = _StatefulClient()
    client.rows["/v1/swaps/ir"] = [
        {"id": "s-1", "name": "Old swap", "request": {"effective_date": "2026-02-11"}},
        {
            "id": "w-1",
            "name": "1794548551757_x",
            "request": {
                "__wrapper__": True,
                "appId": "s-1",
                "request": {"pricing": {"as_of_date": "2026-02-09"}},
            },
        },
    ]
    await seed.Seeder(client).adopt(["swaps_ir:Old swap"])
    marked = {path: body for path, body, _h in client.patched}
    assert marked["/v1/swaps/ir/s-1"]["request"][seed.SEED_MARKER_KEY]["anchor"] == "2026-02-09"
    assert marked["/v1/swaps/ir/w-1"]["request"][seed.SEED_MARKER_KEY]["anchor"] == "2026-02-09"


async def test_adopt_trade_without_date_refuses() -> None:
    client = _StatefulClient()
    client.rows["/v1/swaps/ir"] = [{"id": "s-1", "name": "Old swap", "request": {}}]
    with pytest.raises(SystemExit):
        await seed.Seeder(client).adopt(["swaps_ir:Old swap"])


def test_seed_change_reasons_match_the_roll_job() -> None:
    # The roll job registers only entities created / adopted with these
    # reasons; a drift would silently stop the daily roll.
    from quantra_md_ingester import roll  # noqa: PLC0415

    assert seed.SEED_CHANGE_REASON == roll.SEED_CHANGE_REASON
    assert seed.ADOPT_CHANGE_REASON == roll.ADOPT_CHANGE_REASON
    assert seed.SEED_HEADERS == {"X-Change-Reason": roll.SEED_CHANGE_REASON}


def test_former_script_name_runs_the_renamed_script() -> None:
    shim = _SEED_PATH.with_name("seed_demo_entities.py").read_text()
    assert "seed_reference_entities.py" in shim


class _PagedProductClient(_StatefulClient):
    """A product table larger than one page: a list without ``q`` returns only newer rows."""

    def __init__(self) -> None:
        super().__init__()
        self.calls: list[dict[str, Any]] = []

    async def get(self, path: str, params: dict[str, Any] | None = None) -> _FakeResp:
        if path == "/v1/swaps/ir" and params is not None:
            self.calls.append(dict(params))
            rows = self.rows.get(path, [])
            q = params.get("q")
            if q is None:
                return _FakeResp(200, {"items": []})  # page 1 = thousands of other trades
            return _FakeResp(200, {"items": [r for r in rows if q in (r["name"], r["id"])]})
        return await super().get(path, params)


async def test_ensure_finds_an_existing_trade_by_name_on_a_large_table() -> None:
    client = _PagedProductClient()
    client.rows["/v1/swaps/ir"] = [{"id": "t-1", "name": "Example swap", "request": {}}]
    seeder = seed.Seeder(client)
    got = await seeder._ensure("/v1/swaps/ir", {"name": "Example swap", "request": {}}, "trade")
    assert got == "t-1"
    assert client.posted == []
    assert client.calls[-1]["q"] == "Example swap"


# --- index fixings from market-data series ----------------------------------


def test_seeded_indices_read_their_fixings_from_a_seeded_series() -> None:
    from quantra_md_ingester.canonical import validate_canonical_id  # noqa: PLC0415
    from quantra_orchestrator.pricing.fixings import fixings_source_of  # noqa: PLC0415

    series = {s["canonical_id"] for s in seed.FIXING_SERIES}
    for cid in series:
        validate_canonical_id(cid)
    named = {}
    for idx in seed._REAL_INDICES:
        source = fixings_source_of(idx)
        assert source is not None, idx["id"]
        named[idx["id"]] = source.quote_id
    assert named == {
        "SONIA": "GBP.RATES.BOE.SONIA.1D.RATE",
        "SOFR": "USD.RATES.FRED.SOFR.1D.RATE",
    }
    # The example indices are self-contained: no series, so a synthetic fixing
    # on the pricing date never moves the example trades off their own curve.
    for idx in seed._EXAMPLE_INDICES:
        assert fixings_source_of(idx) is None, idx["id"]
    # The example books' own index rows read them instead.
    books = _books_module()
    assert books.BOOK_FIXINGS_SERIES == {
        "ESTR": "EUR.RATES.FRED.ECBESTRVOLWGTTRMDMNRT.1D.RATE",
        "EURIBOR_6M": "EUR.RATES.SYN.EURIBOR6M.1D.RATE",
        "SOFR": "USD.RATES.FRED.SOFR.1D.RATE",
    }
    assert set(named.values()) | set(books.BOOK_FIXINGS_SERIES.values()) == series


def _books_module() -> Any:
    path = Path(__file__).resolve().parents[3] / "scripts" / "seed_demo_books.py"
    spec = importlib.util.spec_from_file_location("seed_demo_books_for_fixings", path)
    assert spec is not None
    assert spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module  # its dataclasses look their module up
    spec.loader.exec_module(module)
    return module


def test_book_fixings_fill_only_where_the_series_has_no_value() -> None:
    books = _books_module()
    dates = ["2026-04-01", "2026-04-02", "2026-04-03", "2026-04-06", "2026-04-07"]
    # The series starts on 2 Apr and has no value on 3 Apr (a day the index
    # calendar fixes and the publisher did not).
    series = {"2026-04-02": 0.0366, "2026-04-06": 0.0365, "2026-04-07": 0.0362}
    fixings, flat, carried = books._book_fixings(dates, series, 0.04)
    assert fixings == [
        {"date": "2026-04-01", "value": 0.04},
        {"date": "2026-04-03", "value": 0.0366},
    ]
    assert (flat, carried) == (1, 1)
    everything, flat, carried = books._book_fixings(dates, {}, 0.04)
    assert [f["value"] for f in everything] == [0.04] * 5
    assert (flat, carried) == (5, 0)


class _FakeBooksApi:
    """``Api`` of seed_demo_books: an index table holding an OLD-format example row."""

    def __init__(self) -> None:
        self.created: list[dict[str, Any]] = []
        # A row saved by an old portal: no currency column, body keys id / family.
        self.indices = {
            "EURIBOR_6M": {
                "id": "00000000-0000-0000-0000-000000000006",
                "name": "EURIBOR_6M",
                "kind": "IBOR",
                "currency": None,
                "calendar": "TARGET",
                "day_counter": "Actual360",
                "body": {"id": "EURIBOR_6M", "family": "Euribor", "tenor": "6M"},
            }
        }

    async def by_name(self, path: str) -> dict[str, dict[str, Any]]:
        assert path == "/v1/indices"
        return dict(self.indices)

    async def create(self, path: str, payload: dict[str, Any]) -> dict[str, Any]:
        assert path == "/v1/indices"
        self.created.append(payload)
        return {"id": "11111111-1111-1111-1111-111111111111", **payload}


@pytest.mark.asyncio
async def test_books_index_is_defined_not_copied_from_an_old_example_row(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    books = _books_module()
    api = _FakeBooksApi()

    async def days(_api: Any, calendar: str, start: date, end: date) -> list[str]:
        assert calendar == "TARGET"
        return ["2026-11-17", "2026-11-18"]

    async def series(_quote_id: str, _start: str, _end: str) -> dict[str, float]:
        return {"2026-11-18": 0.021}

    monkeypatch.setattr(books, "_business_days", days)
    monkeypatch.setattr(books, "_series_values", series)
    await books._fixings_index(
        api,
        "EURIBOR_6M",
        name="Example · Euribor 6M with fixings (books)",
        rate=0.02,
        days_back=200,
        as_of=date(2026, 11, 19),
    )
    (payload,) = api.created
    assert payload["currency"] == "EUR"
    assert payload["kind"] == "IBOR"
    body = payload["body"]
    # Its own market id and family name; nothing of the old row's body.
    assert body["local_id"] == "EURIBOR_6M_BOOKS"
    assert body["source_name"] == "EURIBOR_6M_BOOKS"
    assert "id" not in body
    assert "family" not in body
    assert body["tenor_number"] == 6
    assert body["fixings_source"] == {
        "kind": "series",
        "quote_id": "EUR.RATES.SYN.EURIBOR6M.1D.RATE",
    }
    assert body["fixings"] == [{"date": "2026-11-17", "value": 0.02}]
    # Every book index is fully defined (currency, calendar, own id).
    for market_id in books.BOOK_INDEX_IDS:
        p = books.book_index_payload(market_id, market_id)
        assert p["currency"] in ("EUR", "USD")
        assert p["body"]["local_id"] == books.BOOK_INDEX_IDS[market_id]


# --- example commodities book: dated examples removed on upgrade -------------


class _PositionsClient:
    """Positions of one book; DELETE records which positions were removed."""

    def __init__(self, items: list[dict[str, Any]]) -> None:
        self.items = items
        self.deleted: list[tuple[str, dict[str, str]]] = []

    async def get(self, path: str, params: dict[str, Any] | None = None) -> _FakeResp:
        return _FakeResp(200, {"items": [i for i in self.items if i["id"] not in self._gone()]})

    async def delete(self, path: str, headers: dict[str, str] | None = None) -> _FakeResp:
        self.deleted.append((path, dict(headers or {})))
        return _FakeResp(204, {})

    def _gone(self) -> set[str]:
        return {p.rsplit("/", 1)[1] for p, _h in self.deleted}


@pytest.mark.asyncio
async def test_dated_commodity_examples_leave_the_example_book_only() -> None:
    items = [
        {"id": "p-dated", "product_kind": "commodity_swaps", "trade_id": "dated-1"},
        {"id": "p-rolling", "product_kind": "commodity_swaps", "trade_id": "rolling-1"},
        # Someone else's trade in the example book: kept.
        {"id": "p-visitor", "product_kind": "commodity_swaps", "trade_id": "visitor-1"},
        # Same id under another kind: not the dated example.
        {"id": "p-other-kind", "product_kind": "swaps_ir", "trade_id": "dated-1"},
    ]
    client = _PositionsClient(items)
    seeder = seed.Seeder(client, boe_data=False)
    await seeder._remove_positions("book-1", {("commodity_swaps", "dated-1")})
    assert [p for p, _h in client.deleted] == ["/v1/positions/p-dated"]
    assert client.deleted[0][1]["X-Change-Reason"]
    # Idempotent: nothing left to remove on a second run.
    await seeder._remove_positions("book-1", {("commodity_swaps", "dated-1")})
    assert len(client.deleted) == 1
