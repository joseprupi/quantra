"""Hermetic tests for ``scripts/set_role_passwords.py`` (loaded by path).

A live check against Postgres runs when ``QUANTRA_ROLE_PASSWORDS_TEST_DSN``
holds an admin DSN of a throwaway database.
"""

from __future__ import annotations

import importlib.util
import os
import sys
from pathlib import Path

import pytest

_PATH = Path(__file__).resolve().parents[3] / "scripts" / "set_role_passwords.py"
_spec = importlib.util.spec_from_file_location("set_role_passwords", _PATH)
assert _spec is not None
assert _spec.loader is not None
srp = importlib.util.module_from_spec(_spec)
sys.modules["set_role_passwords"] = srp
_spec.loader.exec_module(srp)


def test_only_set_and_non_empty_variables_are_applied() -> None:
    env = {
        "POSTGRES_APP_RW_PASSWORD": "a",
        "POSTGRES_APP_RO_PASSWORD": "",
        "POSTGRES_MD_RO_PASSWORD": "m",
    }
    assert srp.requested(env) == [("app_rw", "a"), ("md_ro", "m")]


def test_password_literal_is_quoted() -> None:
    stmt = srp.alter_statement("app_rw", "it's $$ :x %s")
    assert stmt == "ALTER ROLE app_rw PASSWORD 'it''s $$ :x %s'"


def test_dsn_is_normalised_to_asyncpg() -> None:
    assert srp.async_url("postgresql://u:p@h:5432/d") == "postgresql+asyncpg://u:p@h:5432/d"
    assert srp.async_url("postgresql+asyncpg://u@h/d") == "postgresql+asyncpg://u@h/d"


async def test_nothing_to_do_without_variables(capsys: pytest.CaptureFixture[str]) -> None:
    assert await srp.main({}) == 0
    assert "nothing to do" in capsys.readouterr().out


async def test_admin_dsn_required_when_a_password_is_set(
    capsys: pytest.CaptureFixture[str],
) -> None:
    assert await srp.main({"POSTGRES_APP_RW_PASSWORD": "x"}) == 2
    assert "POSTGRES_DSN_ADMIN" in capsys.readouterr().err


_LIVE_DSN = os.environ.get("QUANTRA_ROLE_PASSWORDS_TEST_DSN", "")


@pytest.mark.skipif(not _LIVE_DSN, reason="set QUANTRA_ROLE_PASSWORDS_TEST_DSN to run")
async def test_live_sets_password_and_skips_missing_role(
    capsys: pytest.CaptureFixture[str],
) -> None:
    env = {
        "POSTGRES_DSN_ADMIN": _LIVE_DSN,
        "POSTGRES_MD_RO_PASSWORD": "md_ro",
        "POSTGRES_NOTES_PASSWORD": "never-printed-7f3a",
    }
    assert await srp.main(env) == 0
    out = capsys.readouterr().out
    assert "md_ro: password set" in out
    assert "notes_rw: role does not exist, skipped" in out
    assert "never-printed-7f3a" not in out
