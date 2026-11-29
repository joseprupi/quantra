"""The Andreasen-Huge (2010) published-data sheet parses as an engine sheet.

Package file ``data/option_sheets/andreasen_huge_2010.json`` (see the README
there): the paper's mid vols as tabulated in QuantLib's test suite, priced
with Black-76 at r = q = 0 and a stated synthetic spread. Not vendor data.
"""

from __future__ import annotations

import json
import math
from collections import Counter
from pathlib import Path
from typing import Any

from fastapi.testclient import TestClient

from quantra_common.auth.context import ApiKeyRecord
from quantra_common.engine_client.fb_json import from_json
from quantra_common.settings import Environment, LogLevel
from quantra_orchestrator.app import create_app
from quantra_orchestrator.settings import OrchestratorSettings
from quantra_orchestrator.sheets.bundled import bundled_dir

FIXTURE = Path(str(bundled_dir())) / "andreasen_huge_2010.json"
API_KEY = "key-ah"
H = {"X-API-Key": API_KEY}

EXPECTED_EXPIRIES = {
    "2010-03-10": 15,
    "2010-04-07": 14,
    "2010-05-12": 14,
    "2010-06-09": 14,
    "2010-09-08": 14,
    "2010-12-08": 14,
    "2011-12-07": 14,
    "2012-06-05": 6,
    "2012-12-11": 14,
    "2013-12-10": 14,
    "2014-12-09": 13,
    "2015-12-08": 9,
}


def _doc() -> dict[str, Any]:
    doc: dict[str, Any] = json.loads(FIXTURE.read_text())
    return doc


def _client() -> TestClient:
    async def _lookup(key: str) -> ApiKeyRecord | None:
        if key != API_KEY:
            return None
        return ApiKeyRecord(
            api_key_id="ak-ah",
            owner_uid="user-ah",
            name="AH",
            email="ah@example.com",
            tier="free",
            active=True,
        )

    app = create_app(
        OrchestratorSettings(env=Environment.DEV, log_level=LogLevel.WARNING, build_sha="t"),
        api_key_lookup=_lookup,
    )
    return TestClient(app, raise_server_exceptions=False)


def test_fixture_is_an_engine_sheet() -> None:
    doc = _doc()
    sheet = doc["sheet"]
    from_json("OptionQuoteSheet", sheet)  # raises on any schema mismatch
    assert sheet["id"] == "AH2010_PUBLISHED"
    assert sheet["underlying_id"] == "AH2010"
    assert doc["as_of_date"] == "2010-03-01"
    assert doc["spot"]["value"] == 2772.7
    quotes = sheet["quotes"]
    # 155 non-zero mid vols in the published 29 x 12 table.
    assert len(quotes) == 155
    assert dict(Counter(q["expiry"] for q in quotes)) == EXPECTED_EXPIRIES
    for q in quotes:
        for side in ("call", "put"):
            assert 0.0 <= q[f"{side}_bid"] < q[f"{side}_ask"]
    # Put-call parity at r = q = 0 on the mids: C - P = S - K.
    for q in quotes:
        call = 0.5 * (q["call_bid"] + q["call_ask"])
        put = 0.5 * (q["put_bid"] + q["put_ask"])
        if q["call_bid"] > 0 and q["put_bid"] > 0:
            assert math.isclose(call - put, 2772.7 - q["strike"], abs_tol=1e-6)


def test_parse_route_reads_the_published_sheet() -> None:
    doc = _doc()
    with _client() as client:
        resp = client.post("/v1/option-quotes/sheet/parse", json={"sheet": doc}, headers=H)
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["licensed"] is False
    assert body["as_of_date"] == "2010-03-01"
    assert body["spot"]["value"] == 2772.7
    assert body["spot"]["id"] == "AH2010_SPOT"
    assert body["source"]["spot_from"] == "pasted spot"
    assert body["source"]["lines"] == 155
    assert body["source"]["expiries"] == sorted(EXPECTED_EXPIRIES)
    assert body["sheet"] == doc["sheet"]
