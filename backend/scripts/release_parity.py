"""Release parity set: price the seeded examples by id and compare two runs.

A release check between two platform versions (or two engine images) on
installs seeded with the examples (``QUANTRA_SEED_EXAMPLES=1``). ``record``
calls the API of one running install and saves the full ``result`` of each
call (volatile keys dropped); ``compare`` diffs two such files field by field.

The set (34 calls on a 0.11 install):

* every ``Example · ...`` trade of the seven classic products (IR swap,
  swaption, fixed and floating bond, CDS, equity option, inflation swap)
  priced by id at the example curves' date;
* every ``Example · ...`` commodity swap priced by id at the commodity
  curves' date;
* every ``Example · ...`` commodity curve build and spot-price build.

    uv run python scripts/release_parity.py record http://localhost:8080 before.json
    uv run python scripts/release_parity.py record http://localhost:8080 after.json
    uv run python scripts/release_parity.py compare before.json after.json

``compare`` exits 1 when a call differs or is missing; row ids (UUIDs) are
not compared, so two separate installs can be compared. Uses only the API (no
database access) and the standard library.
"""

from __future__ import annotations

import json
import re
import sys
import urllib.error
import urllib.request
from typing import Any

EX = "Example · "
VOLATILE = {
    "request_id",
    "timing",
    "elapsed_ms",
    "trace",
    "priced_at",
    "created_at",
    "history_id",
    "pricing_history_id",
}
TRADES = (
    ("/v1/swaps/ir", "/v1/price/swap/ir", "swap_id"),
    ("/v1/swaptions", "/v1/price/swaption", "swaption_id"),
    ("/v1/bonds/fixed", "/v1/price/bonds/fixed", "bond_id"),
    ("/v1/bonds/floating", "/v1/price/bonds/floating", "bond_id"),
    ("/v1/cds", "/v1/price/cds", "cds_id"),
    ("/v1/equity-options", "/v1/price/equity-option", "equity_option_id"),
    ("/v1/swaps/inflation", "/v1/price/swaps/inflation", "swap_id"),
)
TIMEOUT_S = 300
# Row ids differ between two installs (a fresh seed draws new ones); compare
# reads every UUID as the same placeholder.
UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")


class Api:
    def __init__(self, base: str) -> None:
        self.base = base.rstrip("/")

    def get(self, path: str) -> Any:  # noqa: ANN401 -- JSON
        with urllib.request.urlopen(self.base + path, timeout=TIMEOUT_S) as resp:  # noqa: S310
            return json.load(resp)

    def post(self, path: str, body: dict[str, Any]) -> tuple[int, Any]:
        req = urllib.request.Request(  # noqa: S310
            self.base + path,
            data=json.dumps(body).encode(),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=TIMEOUT_S) as resp:  # noqa: S310
                return resp.status, json.load(resp)
        except urllib.error.HTTPError as exc:
            raw = exc.read().decode() or "{}"
            return exc.code, json.loads(raw)


def _clean(value: Any) -> Any:  # noqa: ANN401 -- JSON
    if isinstance(value, dict):
        return {k: _clean(v) for k, v in value.items() if k not in VOLATILE}
    if isinstance(value, list):
        return [_clean(v) for v in value]
    return value


def _entry(code: int, body: Any) -> dict[str, Any]:  # noqa: ANN401 -- JSON
    result = body.get("result") if code == 200 else body.get("code")  # noqa: PLR2004
    return {"status": code, "result": _clean(result)}


def record(base: str, out_path: str) -> int:
    api = Api(base)
    curves = {c["name"]: c for c in api.get("/v1/curves?limit=200")["items"]}
    as_of = curves[f"{EX}EUR ESTR discount"]["reference_date"]
    out: dict[str, Any] = {"_as_of": as_of}
    query = "?limit=200&include_graph_rows=true&q=Example%20%C2%B7"
    for list_path, route, key in TRADES:
        for row in api.get(list_path + query)["items"]:
            if (row.get("request") or {}).get("__wrapper__") or not row["name"].startswith(EX):
                continue
            out[f"trade|{row['name']}"] = _entry(*api.post(route, {key: row["id"], "as_of": as_of}))
    commodity_curves = api.get("/v1/commodity-curves?limit=200")["items"]
    c_as_of = sorted({c["as_of_date"] for c in commodity_curves if c["name"].startswith(EX)})
    out["_commodity_as_of"] = c_as_of
    for row in api.get("/v1/commodity-swaps?limit=200")["items"]:
        if row["name"].startswith(EX) and c_as_of:
            # Each swap prices only at its curves' date: the dated examples at
            # theirs, the rolling ones at the roll date. Newest date first;
            # keep the first answer that is not a date refusal.
            for c_date in reversed(c_as_of):
                body = {"commodity_swap_id": row["id"], "as_of": c_date}
                code, res = api.post("/v1/price/swap/commodity", body)
                refused = isinstance(res, dict) and res.get("code") == "pricing_as_of_mismatch"
                if not refused or c_date == c_as_of[0]:
                    break
            out[f"cswap|{row['name']}"] = _entry(code, res)
    for row in commodity_curves:
        if row["name"].startswith(EX):
            body = {"commodity_curve_id": row["id"]}
            out[f"ccurve|{row['name']}"] = _entry(*api.post("/v1/commodity-curves/build", body))
    for row in api.get("/v1/commodity-spot-prices?limit=200")["items"]:
        if row["name"].startswith(EX):
            body = {"commodity_spot_price_id": row["id"]}
            out[f"cspot|{row['name']}"] = _entry(*api.post("/v1/commodity-curves/build", body))
    with open(out_path, "w") as fh:
        json.dump(out, fh, indent=1, sort_keys=True)
    calls = {k: v for k, v in out.items() if not k.startswith("_")}
    ok = sum(1 for v in calls.values() if v["status"] == 200)  # noqa: PLR2004
    print(f"{len(calls)} calls, {ok} status 200, as_of {as_of}, commodities {c_as_of}")
    for name, entry in sorted(calls.items()):
        res = entry["result"]
        print(entry["status"], name, res.get("npv") if isinstance(res, dict) else res)
    return 0


def _walk(a: Any, b: Any, path: str, out: list[str]) -> None:  # noqa: ANN401 -- JSON
    if isinstance(a, str) and isinstance(b, str) and UUID.match(a) and UUID.match(b):
        return
    if isinstance(a, dict) and isinstance(b, dict):
        for key in sorted(set(a) | set(b)):
            if key not in a or key not in b:
                out.append(f"{path}/{key}: only in {'A' if key in a else 'B'}")
            else:
                _walk(a[key], b[key], f"{path}/{key}", out)
    elif isinstance(a, list) and isinstance(b, list):
        if len(a) != len(b):
            out.append(f"{path}: {len(a)} vs {len(b)} items")
        for i, (x, y) in enumerate(zip(a, b, strict=False)):
            _walk(x, y, f"{path}[{i}]", out)
    elif a != b:
        out.append(f"{path}: {a!r} vs {b!r}")


def compare(path_a: str, path_b: str) -> int:
    with open(path_a) as fh:
        a = json.load(fh)
    with open(path_b) as fh:
        b = json.load(fh)
    print(f"as_of A {a.get('_as_of')} B {b.get('_as_of')}")
    calls_a = {k: v for k, v in a.items() if not k.startswith("_")}
    calls_b = {k: v for k, v in b.items() if not k.startswith("_")}
    missing = sorted(set(calls_a) ^ set(calls_b))
    same = 0
    differ: list[tuple[str, list[str]]] = []
    for name in sorted(set(calls_a) & set(calls_b)):
        diffs: list[str] = []
        _walk(calls_a[name], calls_b[name], "", diffs)
        if diffs:
            differ.append((name, diffs))
        else:
            same += 1
    print(f"{same} identical, {len(differ)} differ, {len(missing)} in one file only")
    for name in missing:
        print(f"  only in one file: {name}")
    for name, diffs in differ:
        print(f"  {name}: {len(diffs)} field(s)")
        for line in diffs[:5]:
            print(f"    {line}")
    return 1 if differ or missing else 0


def main(argv: list[str]) -> int:
    usage = "usage: release_parity.py record <api_url> <out.json> | compare <a.json> <b.json>"
    if len(argv) == 4 and argv[1] == "record":  # noqa: PLR2004
        return record(argv[2], argv[3])
    if len(argv) == 4 and argv[1] == "compare":  # noqa: PLR2004
        return compare(argv[2], argv[3])
    print(usage, file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
