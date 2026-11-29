#!/usr/bin/env python3
"""Check that deploy/docker-compose.release.yml mirrors docker-compose.yml.

Both files are rendered with `docker compose config --format json` and
compared after removing what is allowed to differ: how each platform image
is obtained (`build` in the root file, a pinned `image` + `platform` in the
release file) and the image named by each cron job label. Anything else that
differs (a service, a variable, a port, a dependency, a command) fails.

Usage: python3 .github/scripts/check-compose-parity.py   (from the repository root)
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
FILES = {
    "root": ROOT / "docker-compose.yml",
    "release": ROOT / "deploy" / "docker-compose.release.yml",
}
PLATFORM_IMAGES = ("quantra-orchestrator", "quantra-market-data", "quantra-md-ingester", "quantra-portal")


def render(path: Path) -> dict:
    env = {k: v for k, v in os.environ.items() if not k.startswith(("QUANTRA_", "POSTGRES_", "BIND_ADDR"))}
    env["QUANTRA_VERSION"] = "0.0.0-parity"
    out = subprocess.run(
        ["docker", "compose", "-f", str(path), "--project-directory", str(path.parent),
         "--project-name", "parity", "config", "--format", "json"],
        check=True, capture_output=True, text=True, env=env,
    )
    return json.loads(out.stdout)


def normalise(cfg: dict) -> dict:
    services = cfg.get("services", {})
    for svc in services.values():
        image = svc.get("image", "")
        if any(name in image for name in PLATFORM_IMAGES):
            svc.pop("image", None)
            svc.pop("platform", None)
        svc.pop("build", None)
        labels = svc.get("labels") or {}
        for key in list(labels):
            if key.endswith(".image") and any(name in labels[key] for name in PLATFORM_IMAGES):
                labels[key] = "<platform image>"
    return {"services": services, "volumes": sorted(cfg.get("volumes", {})),
            "networks": {k: v.get("name") for k, v in cfg.get("networks", {}).items()}}


def diff(a: object, b: object, path: str = "") -> list[str]:
    if isinstance(a, dict) and isinstance(b, dict):
        out: list[str] = []
        for key in sorted(set(a) | set(b)):
            if key not in a:
                out.append(f"{path}/{key}: only in release")
            elif key not in b:
                out.append(f"{path}/{key}: only in root")
            else:
                out.extend(diff(a[key], b[key], f"{path}/{key}"))
        return out
    return [] if a == b else [f"{path}: root={a!r} release={b!r}"]


def main() -> int:
    rendered = {name: normalise(render(path)) for name, path in FILES.items()}
    problems = diff(rendered["root"], rendered["release"])
    if problems:
        print("docker-compose.yml and deploy/docker-compose.release.yml differ:")
        for line in problems:
            print("  " + line)
        return 1
    print(f"compose parity: OK ({len(rendered['root']['services'])} services)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
