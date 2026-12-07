"""The option sheets bundled with the package: seed sources of ``app.option_sheets``.

Contract (briefs 17, 18): seven licence-free sheets (five synthetic, two
published) under ``quantra_orchestrator/data/option_sheets`` with ``index.json``
as the catalogue. ``scripts/seed_option_sheets.py`` posts :func:`seed_payload`
of the two published ones (linked to the two curves of :func:`seed_curves`) and
GENERATES the five synthetic ones (:func:`generate_payload`, the bundled
recipes) on the deployment's USD curve; the synthetic files are fixtures only.
No route serves the files (``GET /v1/option-quotes/examples*`` is gone). Each
seed body must be accepted by the parse path unchanged and keep the file's
sheet byte for byte.
"""

from __future__ import annotations

import importlib.util
import math
import subprocess
import sys
from datetime import date
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from quantra_common.auth.context import ApiKeyRecord
from quantra_common.engine_client.fb_json import from_json
from quantra_common.settings import Environment, LogLevel
from quantra_orchestrator.app import create_app
from quantra_orchestrator.pricing._translator import translate_curve
from quantra_orchestrator.pricing.swap_ir.models import ResolvedCurve
from quantra_orchestrator.settings import OrchestratorSettings
from quantra_orchestrator.sheets.bundled import (
    PUBLISHED_CURVE_NAMES,
    SYNTHETIC_RECIPES,
    bundled_dir,
    generate_payload,
    load_catalogue,
    load_document,
    published_ids,
    seed_curves,
    seed_payload,
    synthetic_ids,
)

API_KEY = "key-ex"
H = {"X-API-Key": API_KEY}
BACKEND = Path(__file__).resolve().parents[3]
TOOLS = BACKEND / "tools"
PKG_DIR = Path(str(bundled_dir()))

EXPECTED: dict[str, tuple[str, str]] = {
    "synthetic_index_a_calm": ("Index A (SPX-like), calm", "synthetic"),
    "synthetic_index_a_stressed": ("Index A (SPX-like), stressed", "synthetic"),
    "synthetic_index_b": ("Index B (NDX-like)", "synthetic"),
    "synthetic_index_c": ("Index C (RUT-like)", "synthetic"),
    "synthetic_broken": ("Index A with defects", "synthetic"),
    "andreasen_huge_2010": ("Andreasen-Huge 2010 (published)", "published"),
    "dax_sepp_2002": ("DAX 2002, Sepp (published)", "published"),
}
EXPECTED_IDS = list(EXPECTED)


def _client() -> TestClient:
    async def _lookup(key: str) -> ApiKeyRecord | None:
        if key != API_KEY:
            return None
        return ApiKeyRecord(
            api_key_id="ak-ex",
            owner_uid="user-ex",
            name="EX",
            email="ex@example.com",
            tier="free",
            active=True,
        )

    settings = OrchestratorSettings(env=Environment.DEV, log_level=LogLevel.WARNING, build_sha="t")
    app = create_app(settings, api_key_lookup=_lookup)
    return TestClient(app, raise_server_exceptions=False)


def _doc(sheet_id: str) -> dict[str, Any]:
    return load_document(sheet_id)


def test_package_ships_only_the_published_sheets() -> None:
    # The synthetic sheets are generated, never stored in the package.
    names = sorted(p.name for p in PKG_DIR.glob("*.json"))
    assert names == ["andreasen_huge_2010.json", "dax_sepp_2002.json", "index.json"]


def test_catalogue_matches_the_files() -> None:
    items = load_catalogue()
    assert [i["id"] for i in items] == EXPECTED_IDS
    for item in items:
        doc = _doc(item["id"])
        quotes = doc["sheet"]["quotes"]
        assert item["lines"] == len(quotes)
        assert item["expiries"] == len({q["expiry"] for q in quotes})
        assert item["strike_min"] == min(q["strike"] for q in quotes)
        assert item["strike_max"] == max(q["strike"] for q in quotes)
        assert item["spot"] == doc["spot"]["value"]
        assert item["as_of_date"] == doc["as_of_date"]
        assert item["underlying_id"] == doc["sheet"]["underlying_id"]
        expected_filter = (
            {"max_relative_spread": 0.15} if item["id"] == "synthetic_index_b" else None
        )
        assert item["filter"] == expected_filter


@pytest.mark.parametrize("sheet_id", EXPECTED_IDS)
def test_seed_payload_names_kinds_provenance(sheet_id: str) -> None:
    body = seed_payload(sheet_id)
    name, kind = EXPECTED[sheet_id]
    assert body["name"] == name
    assert body["kind"] == kind
    assert body["currency"] == ("EUR" if sheet_id == "dax_sepp_2002" else "USD")
    doc = _doc(sheet_id)
    assert body["sheet_json"] == {k: doc[k] for k in ("as_of_date", "spot", "sheet")}
    prov = body["provenance"]
    assert prov["source"]
    assert prov["license"]
    assert prov["note"]
    if kind == "published":
        assert prov["citation"]
        assert "published table" in prov["license"]
    else:
        assert prov["license"] == "synthetic (Quantra)"
        assert prov["generator"].startswith("backend/tools/make_synthetic_sheet.py")
        assert isinstance(prov["seed"], int)
        assert prov["parameters"]
        assert prov["model"]
        assert prov["regime"]
    if sheet_id == "synthetic_broken":
        assert len(prov["defects"]["crossed"]) == 20
    assert body["filter"] == (
        {"max_relative_spread": 0.15} if sheet_id == "synthetic_index_b" else None
    )
    assert "rates" not in body
    assert body["discount_curve_id"] is None
    assert seed_payload(sheet_id, "c-1")["discount_curve_id"] == "c-1"


def test_seed_split_published_and_generated() -> None:
    assert published_ids() == ["andreasen_huge_2010", "dax_sepp_2002"]
    assert synthetic_ids() == [k for k, (_, kind) in EXPECTED.items() if kind == "synthetic"]
    assert set(PUBLISHED_CURVE_NAMES) == set(published_ids())
    calm = generate_payload("synthetic_index_a_calm", "cid")
    assert calm == {
        "name": "Index A (SPX-like), calm",
        "profile": "index_a",
        "regime": "calm",
        "seed": 101,
        "defects": False,
        "discount_curve_id": "cid",
    }
    assert generate_payload("synthetic_broken", "cid")["defects"] is True
    assert SYNTHETIC_RECIPES["synthetic_index_b"] == ("index_b", "calm", 201, False)
    with pytest.raises(KeyError):
        generate_payload("dax_sepp_2002", "cid")


def test_seed_curves_are_the_papers_curves_and_translate() -> None:
    curves = {c["name"]: c for c in seed_curves()}
    assert set(curves) == set(PUBLISHED_CURVE_NAMES.values())
    ah = curves["Andreasen-Huge 2010 flat 0%"]
    assert (ah["currency"], ah["reference_date"]) == ("USD", "2010-03-01")
    assert [p["point"]["zero_rate"] for p in ah["points"]] == [0.0, 0.0]
    dax = curves["DAX 2002 zero curve (Sepp)"]
    assert (dax["currency"], dax["reference_date"]) == ("EUR", "2002-11-05")
    nodes = load_catalogue()[-1]["rates"]["discount"]["nodes"]
    assert [(p["point"]["date"], p["point"]["zero_rate"]) for p in dax["points"]] == [
        (n["date"], n["zero_rate"]) for n in nodes
    ]
    assert len(dax["points"]) == 9  # the reference date + the 8 published nodes
    for body in curves.values():
        assert body["body"]["bootstrap_trait"] == "InterpolatedZero"
        ts = translate_curve(
            ResolvedCurve(
                name=body["name"],
                currency=body["currency"],
                day_counter=body["day_counter"],
                reference_date=date.fromisoformat(body["reference_date"]),
                points=body["points"],
                body=body["body"],
            ),
            {},
            default_reference_date=body["reference_date"],
            missing_quotes=[],
        )
        assert len(ts.points) == len(body["points"])


@pytest.mark.parametrize("sheet_id", EXPECTED_IDS)
def test_seed_sheet_parses_to_the_file(sheet_id: str) -> None:
    body = seed_payload(sheet_id)
    with _client() as client:
        parsed = client.post(
            "/v1/option-quotes/sheet/parse", json={"sheet": body["sheet_json"]}, headers=H
        )
    assert parsed.status_code == 200, parsed.text
    ref = parsed.json()
    doc = load_document(sheet_id)
    assert ref["sheet"] == doc["sheet"]
    assert ref["spot"] == doc["spot"]
    assert ref["as_of_date"] == doc["as_of_date"]


def test_example_routes_are_gone() -> None:
    with _client() as client:
        for path in (
            "/v1/option-quotes/examples",
            "/v1/option-quotes/examples/synthetic_index_c",
        ):
            assert client.get(path, headers=H).status_code == 404


def test_unknown_bundled_id_is_refused() -> None:
    for bad in ("nope", "index", "../index", "synthetic_index_a_calm.truth"):
        with pytest.raises(KeyError):
            load_document(bad)


def _n(x: float) -> float:
    return 0.5 * math.erfc(-x / math.sqrt(2.0))


def _bs(call: bool, s: float, k: float, t: float, r: float, *, vol: float) -> float:
    df = math.exp(-r * t)
    f = s / df
    sd = vol * math.sqrt(t)
    d1 = math.log(f / k) / sd + 0.5 * sd
    n = _n
    if call:
        return df * (f * n(d1) - k * n(d1 - sd))
    return df * (k * n(sd - d1) - f * n(-d1))


def test_dax_sheet_reprices_the_published_vols() -> None:
    doc = _doc("dax_sepp_2002")
    from_json("OptionQuoteSheet", doc["sheet"])
    src = doc["_source"]
    assert doc["as_of_date"] == "2002-11-05"
    assert doc["spot"]["value"] == 4468.17
    quotes = doc["sheet"]["quotes"]
    assert len(quotes) == 104
    nodes = {n["date"]: n["zero_rate"] for n in src["rates"]["nodes"]}
    as_of = date.fromisoformat(doc["as_of_date"])
    spec = importlib.util.spec_from_file_location("make_dax_sheet", TOOLS / "make_dax_sheet.py")
    assert spec is not None
    assert spec.loader is not None
    dax = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(dax)
    vols = {
        ((as_of.toordinal() + d), k): dax.VOLS[s * len(dax.DAYS) + m]
        for m, d in enumerate(dax.DAYS)
        for s, k in enumerate(dax.STRIKES)
    }
    for q in quotes:
        exp = date.fromisoformat(q["expiry"])
        days = (exp - as_of).days
        r = nodes[q["expiry"]]
        vol = vols[(exp.toordinal(), q["strike"])]
        t = days / 365.0
        for side in ("call", "put"):
            mid = 0.5 * (q[f"{side}_bid"] + q[f"{side}_ask"])
            if q[f"{side}_bid"] > 0:
                assert math.isclose(
                    mid, _bs(side == "call", 4468.17, q["strike"], t, r, vol=vol), rel_tol=1e-12
                )
        # Put-call parity on the mids with q = 0: C - P = S - K e^-rT.
        if q["call_bid"] > 0 and q["put_bid"] > 0:
            c = 0.5 * (q["call_bid"] + q["call_ask"])
            p = 0.5 * (q["put_bid"] + q["put_ask"])
            assert math.isclose(c - p, 4468.17 - q["strike"] * math.exp(-r * t), abs_tol=1e-8)


@pytest.mark.parametrize(
    "script", ["make_example_index.py", "make_dax_sheet.py", "make_ah_sheet.py"]
)
def test_generated_files_are_current(script: str) -> None:
    res = subprocess.run(  # noqa: S603
        [sys.executable, str(TOOLS / script), "--check"],
        capture_output=True,
        text=True,
        check=False,
    )
    assert res.returncode == 0, res.stdout + res.stderr
