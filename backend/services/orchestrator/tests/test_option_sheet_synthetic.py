"""The synthetic catalogue sheets are engine sheets the platform parses.

The sheets (and their noise-free ``truth``) are built in memory by
``quantra_orchestrator.sheets.generator`` (Heston / Bates prices, hand-set
spreads and volumes; no market data), once per test session.
``fixtures/option_sheets/synthetic_fingerprints.json`` pins a sha256 of each
one, so an unintended change to the generator fails here. After an intended
change, regenerate the fingerprints (see ``_fingerprints`` below) and say
why in the commit.
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import subprocess
import sys
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from quantra_common.auth.context import ApiKeyRecord
from quantra_common.engine_client.fb_json import from_json
from quantra_common.settings import Environment, LogLevel
from quantra_orchestrator.app import create_app
from quantra_orchestrator.settings import OrchestratorSettings

FINGERPRINTS = Path(__file__).parent / "fixtures" / "option_sheets" / "synthetic_fingerprints.json"
BACKEND = Path(__file__).resolve().parents[3]
SCRIPT = BACKEND / "tools" / "make_synthetic_sheet.py"
API_KEY = "key-syn"
H = {"X-API-Key": API_KEY}

# name -> (spot, lines, expiries, quoted sides)
EXPECTED: dict[str, tuple[float, int, int, int]] = {
    "synthetic_index_a_calm": (5000.0, 13773, 78, 27393),
    "synthetic_index_a_stressed": (5000.0, 13773, 78, 27411),
    "synthetic_index_b": (20000.0, 7968, 43, 15788),
    "synthetic_index_c": (2500.0, 4680, 39, 9298),
    "synthetic_broken": (5000.0, 13773, 78, 27395),
}
SIDES = ("call", "put")


def _reject_constant(name: str) -> Any:
    raise ValueError(f"non-finite JSON constant {name}")


def _load(path: Path) -> dict[str, Any]:
    doc: dict[str, Any] = json.loads(path.read_text(), parse_constant=_reject_constant)
    return doc


def _built_text(name: str) -> tuple[str, str]:
    """``generator.dump`` text of (sheet, truth) for one catalogue sheet (cached)."""

    from quantra_orchestrator.sheets import generator  # noqa: PLC0415

    if not generator.quantlib_available():
        pytest.skip("QuantLib not installed in this env")
    return generator.catalogue_sheet(name)


def _sheet(name: str) -> dict[str, Any]:
    doc: dict[str, Any] = json.loads(_built_text(name)[0], parse_constant=_reject_constant)
    return doc


def _truth(name: str) -> dict[str, Any]:
    doc: dict[str, Any] = json.loads(_built_text(name)[1], parse_constant=_reject_constant)
    return doc


def _fingerprints() -> dict[str, Any]:
    """Pinned fingerprints: sha256 of ``generator.catalogue_sheet(name)`` texts.

    After an intended generator change, recompute them the same way (and the
    counts) and rewrite the file in the same commit.
    """

    doc: dict[str, Any] = _load(FINGERPRINTS)["sheets"]
    return doc


def _client() -> TestClient:
    async def _lookup(key: str) -> ApiKeyRecord | None:
        if key != API_KEY:
            return None
        return ApiKeyRecord(
            api_key_id="ak-syn",
            owner_uid="user-syn",
            name="SYN",
            email="syn@example.com",
            tier="free",
            active=True,
        )

    app = create_app(
        OrchestratorSettings(env=Environment.DEV, log_level=LogLevel.WARNING, build_sha="t"),
        api_key_lookup=_lookup,
    )
    return TestClient(app, raise_server_exceptions=False)


@pytest.mark.parametrize("name", sorted(EXPECTED))
def test_sheet_schema_counts_and_quotes(name: str) -> None:
    assert len(_built_text(name)[0]) <= 3 * 1024 * 1024
    doc = _sheet(name)
    spot, n_lines, n_exp, n_sides = EXPECTED[name]
    sheet = doc["sheet"]
    from_json("OptionQuoteSheet", sheet)  # raises on any schema mismatch
    assert doc["_provenance"]["data"] == "synthetic; no market data"
    assert doc["spot"]["value"] == spot
    assert sheet["option_style"] == "European"
    quotes = sheet["quotes"]
    assert len(quotes) == n_lines
    assert len({q["expiry"] for q in quotes}) == n_exp
    assert sum(1 for q in quotes for s in SIDES if f"{s}_ask" in q) == n_sides
    # Ordered by expiry then strike, no duplicate line.
    keys = [(q["expiry"], q["strike"]) for q in quotes]
    assert keys == sorted(keys)
    assert len(set(keys)) == len(keys)
    crossed = []
    for q in quotes:
        assert q["expiry"] > doc["as_of_date"]
        assert q["strike"] > 0
        for s in SIDES:
            if f"{s}_ask" not in q:
                assert f"{s}_bid" not in q
                continue
            bid, ask = q[f"{s}_bid"], q[f"{s}_ask"]
            assert math.isfinite(bid)
            assert math.isfinite(ask)
            assert bid >= 0.0
            assert ask > 0.0
            assert q[f"{s}_volume"] >= 0.0
            assert q[f"{s}_open_interest"] >= 0.0
            if bid > 0 and bid > ask:
                crossed.append({"expiry": q["expiry"], "strike": q["strike"], "side": s})
    if name == "synthetic_broken":
        defects = doc["_provenance"]["defects"]
        assert crossed == defects["crossed"]
        assert len(crossed) == 20
        assert defects["calendar_violation"]["vol_scale"] == 0.7
        assert len(defects["stale"]) == 6
    else:
        assert crossed == []


@pytest.mark.parametrize("name", sorted(EXPECTED))
def test_truth_matches_sheet_lines(name: str) -> None:
    doc = _sheet(name)
    truth = _truth(name)
    lines = truth["lines"]
    assert [(t["expiry"], t["strike"]) for t in lines] == [
        (q["expiry"], q["strike"]) for q in doc["sheet"]["quotes"]
    ]
    r, q_ = truth["rates"]["r"], truth["rates"]["q"]
    as_of = doc["as_of_date"]
    for t in lines:
        assert t["call"] >= 0.0
        assert t["put"] >= 0.0
        assert 0.01 < t["vol"] < 2.0
    # Put-call parity holds on the true prices: C - P = S e^-qT - K e^-rT.
    from datetime import date  # noqa: PLC0415

    for t in lines[:: max(len(lines) // 50, 1)]:
        tau = (date.fromisoformat(t["expiry"]) - date.fromisoformat(as_of)).days / 365.0
        fwd_leg = truth["spot"] * math.exp(-q_ * tau) - t["strike"] * math.exp(-r * tau)
        if t["put"] > 1e-6 and t["call"] > 1e-6:
            assert math.isclose(t["call"] - t["put"], fwd_leg, abs_tol=1e-5)


@pytest.mark.parametrize("name", sorted(EXPECTED))
def test_parse_route_reads_the_synthetic_sheet(name: str) -> None:
    doc = _sheet(name)
    with _client() as client:
        resp = client.post("/v1/option-quotes/sheet/parse", json={"sheet": doc}, headers=H)
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["licensed"] is False
    assert body["spot"]["value"] == EXPECTED[name][0]
    assert body["source"]["lines"] == EXPECTED[name][1]
    assert len(body["source"]["expiries"]) == EXPECTED[name][2]
    assert body["sheet"] == doc["sheet"]


def test_observation_parameters_are_hand_set_and_shaped() -> None:
    """The observation layer is code (no data file) and has the intended shape."""

    from quantra_orchestrator.sheets import generator  # noqa: PLC0415

    sheets_dir = Path(generator.__file__).parent
    assert not list(sheets_dir.glob("*stats*.json"))
    params = generator.observation_parameters()["profiles"]
    assert set(params) == {"index_a", "index_b", "index_c"}
    for prof in params.values():
        buckets = prof["buckets"]
        assert len(buckets) == 20
        for d in ("d1_7", "d8_60", "d61_365", "d366_plus"):
            atm = buckets[f"atm|{d}"]["rel_half_spread_med"]
            # Wider in relative terms away from the money; no zero bid at the money.
            assert buckets[f"put_wing|{d}"]["rel_half_spread_med"] > atm
            assert buckets[f"call_wing|{d}"]["rel_half_spread_med"] > atm
            assert buckets[f"atm|{d}"]["p_bid_zero"] == 0.0
            for b in (buckets[f"{k}|{d}"] for k in ("put_wing", "atm", "call_wing")):
                assert 0.0 < b["rel_half_spread_med"] < 0.5
                assert 0.0 <= b["p_bid_zero"] <= 0.5
    a = params["index_a"]["buckets"]["atm|d8_60"]["rel_half_spread_med"]
    b = params["index_b"]["buckets"]["atm|d8_60"]["rel_half_spread_med"]
    assert b > a  # Index B is the wide-spread profile


@pytest.mark.parametrize("name", sorted(EXPECTED))
def test_generator_matches_the_pinned_fingerprints(name: str) -> None:
    sheet_text, truth_text = _built_text(name)
    pinned = _fingerprints()[name]
    assert hashlib.sha256(sheet_text.encode()).hexdigest() == pinned["sheet_sha256"]
    assert hashlib.sha256(truth_text.encode()).hexdigest() == pinned["truth_sha256"]
    _spot, n_lines, n_exp, n_sides = EXPECTED[name]
    assert (pinned["lines"], pinned["expiries"], pinned["quoted_sides"]) == (
        n_lines,
        n_exp,
        n_sides,
    )


def _ql_python() -> str | None:
    """A python with QuantLib: ``QUANTRA_QL_PYTHON``, else this interpreter."""

    cand = os.environ.get("QUANTRA_QL_PYTHON") or sys.executable
    ok = subprocess.run(  # noqa: S603
        [cand, "-c", "import QuantLib"], capture_output=True, check=False
    )
    return cand if ok.returncode == 0 else None


def test_tool_writes_the_same_sheet(tmp_path: Path) -> None:
    py = _ql_python()
    if py is None:
        pytest.skip("no python with QuantLib (set QUANTRA_QL_PYTHON)")
    res = subprocess.run(  # noqa: S603
        [py, str(SCRIPT), "--out-dir", str(tmp_path), "--only", "synthetic_index_c"],
        capture_output=True,
        text=True,
        check=False,
    )
    assert res.returncode == 0, res.stdout + res.stderr
    assert "synthetic_index_c: 4680 lines" in res.stdout
    written = (tmp_path / "synthetic_index_c.json").read_text()
    pinned = _fingerprints()["synthetic_index_c"]["sheet_sha256"]
    assert hashlib.sha256(written.encode()).hexdigest() == pinned
