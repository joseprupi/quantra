"""The vendored engine batch client equals the engine tag's files (modulo the scripted rewrite).

``quantra_orchestrator/_vendor/quantra_client`` is written by
``tools/regen_engine_bindings.sh`` (``tools/vendor_engine_client.py``) from
an engine tag. Each file = a header naming the tag, then the upstream file
with its ``quantra.`` bindings imports pointed at the orchestrator's
bindings. Checked here: the header names the tag of ``VENDORED.json``;
stripping it and undoing the rewrite gives back the upstream sha256 recorded
there; redoing the rewrite gives the vendored body (no hand edit); with an
engine checkout (``QUANTRA_ENGINE_REPO``) the upstream text is read with
``git show <tag>:<path>`` and compared too. The runner's batch path imports
nothing from an engine checkout.
"""

from __future__ import annotations

import importlib.util
import json
import os
import shutil
import subprocess
from pathlib import Path
from types import ModuleType

import pytest

_BACKEND = Path(__file__).resolve().parents[3]
_VENDOR = _BACKEND / "services/orchestrator/src/quantra_orchestrator/_vendor/quantra_client"


def _tool() -> ModuleType:
    spec = importlib.util.spec_from_file_location(
        "vendor_engine_client", _BACKEND / "tools/vendor_engine_client.py"
    )
    assert spec is not None
    assert spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _manifest() -> dict[str, object]:
    return json.loads((_VENDOR / "VENDORED.json").read_text())  # type: ignore[no-any-return]


def test_vendored_files_equal_the_tag_modulo_the_rewrite() -> None:
    tool = _tool()
    manifest = _manifest()
    files = manifest["files"]
    assert isinstance(files, dict)
    assert set(files) == set(tool.FILES)
    for name, entry in files.items():
        vendored = (_VENDOR / name).read_text()
        assert vendored.startswith(
            tool.header(manifest["tag"], manifest["commit"], entry["upstream_path"])
        )
        body = tool.strip_header(vendored)
        upstream = tool.unrewrite(body)
        assert tool.sha256(upstream) == entry["upstream_sha256"], name
        assert tool.rewrite(upstream) == body, name


def test_vendored_licence_is_the_engine_bsd3() -> None:
    text = (_VENDOR / "LICENSE").read_text()
    assert "Redistribution and use in source and binary forms" in text
    assert "Neither the names of the copyright holders nor the names of quantra" in text


def test_vendored_client_imports_only_the_orchestrator_bindings() -> None:
    for name in ("client.py", "batch.py"):
        text = (_VENDOR / name).read_text()
        assert "\nfrom quantra." not in text
        assert "\nimport quantra." not in text
        assert "from quantra_common.engine_client._generated.quantra." in text
    from quantra_orchestrator._vendor.quantra_client import batch  # noqa: PLC0415

    assert batch.__name__ == "quantra_orchestrator._vendor.quantra_client.batch"


def test_runner_reads_no_engine_checkout() -> None:
    src = _BACKEND / "services/orchestrator/src/quantra_orchestrator"
    for py in src.rglob("*.py"):
        if "_vendor" in py.parts:
            continue
        text = py.read_text()
        assert "QUANTRA_BATCH_CLIENT_PATH" not in text, py
        assert "/root/" not in text, py


def test_against_the_engine_checkout_when_present() -> None:
    repo = os.environ.get("QUANTRA_ENGINE_REPO")
    if not repo or not Path(repo, ".git").exists():
        pytest.skip("QUANTRA_ENGINE_REPO (an engine checkout) not set")
    git = shutil.which("git")
    if git is None:
        pytest.skip("git not installed")
    tool = _tool()
    manifest = _manifest()
    tag = str(manifest["tag"])
    commit = subprocess.run(  # noqa: S603 -- args list, no shell
        [git, "-C", repo, "rev-parse", f"{tag}^{{commit}}"],
        capture_output=True,
        text=True,
        check=True,
    ).stdout.strip()
    assert commit == manifest["commit"]
    files = manifest["files"]
    assert isinstance(files, dict)
    for name, entry in files.items():
        upstream = subprocess.run(  # noqa: S603 -- args list, no shell
            [git, "-C", repo, "show", f"{tag}:{entry['upstream_path']}"],
            capture_output=True,
            text=True,
            check=True,
        ).stdout
        vendored = (_VENDOR / name).read_text()
        assert tool.strip_header(vendored) == tool.rewrite(upstream), name
