"""Tests for `quantra_common.auth`."""

from __future__ import annotations

import pytest

from quantra_common.auth import (
    ApiKeyLookup,
    ApiKeyRecord,
    AuthType,
    verify_api_key,
)

# ----- verify_api_key --------------------------------------------------------


def _lookup_returning(record: ApiKeyRecord | None) -> ApiKeyLookup:
    async def _lookup(_key: str) -> ApiKeyRecord | None:
        return record

    return _lookup


@pytest.mark.asyncio
async def test_verify_api_key_happy_path() -> None:
    rec = ApiKeyRecord(
        api_key_id="k1",
        owner_uid="u-7",
        email="bob@x.io",
        tier="enterprise",
    )
    ctx = await verify_api_key("raw-key", _lookup_returning(rec))
    assert ctx is not None
    assert ctx.auth_type is AuthType.API_KEY
    assert ctx.uid == "u-7"
    assert ctx.api_key_id == "k1"
    assert ctx.tier == "enterprise"


@pytest.mark.asyncio
async def test_verify_api_key_unknown() -> None:
    assert await verify_api_key("raw", _lookup_returning(None)) is None


@pytest.mark.asyncio
async def test_verify_api_key_inactive() -> None:
    rec = ApiKeyRecord(api_key_id="k1", owner_uid="u-7", active=False)
    assert await verify_api_key("raw", _lookup_returning(rec)) is None


@pytest.mark.asyncio
async def test_verify_api_key_empty_key() -> None:
    called = False

    async def _lookup(_key: str) -> ApiKeyRecord | None:
        nonlocal called
        called = True
        return None

    assert await verify_api_key("", _lookup) is None
    assert not called
