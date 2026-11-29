"""Connector-spec loaders.

Centralised here (rather than inline in ``pipeline.py``) so the CLI's
subcommands share one loader per vendor and the parser stays trivially
testable without an event loop.

One JSON layout for every ``configs/<source>/*.json`` file.
"""

from __future__ import annotations

import json
from collections.abc import Mapping
from pathlib import Path
from typing import Any

from quantra_md_ingester.connectors import (
    BoeGovtCurveSeriesSpec,
    BoeOisCurveSeriesSpec,
    BoeSeriesSpec,
    EcbSeriesSpec,
    FredSeriesSpec,
    IndexCloseSeriesSpec,
    SyntheticSeriesSpec,
    TreasurySeriesSpec,
)

# Configs are shipped *inside* the wheel under
# ``quantra_md_ingester/configs`` so a container run uses the exact JSON
# the repo was built with. The Path(__file__).parent / "configs"
# resolution works equally for editable installs and built wheels.
_CONFIGS_DIR: Path = Path(__file__).resolve().parent / "configs"


def default_fred_config_paths(*, include_restricted: bool = False) -> tuple[Path, ...]:
    """FRED configs to ingest.

    ``ust_yields.json`` holds series that may be stored and shown freely.
    ``restricted.json`` holds series whose owners restrict reproduction
    (equity index levels, exchange volatility indices, index-provider
    spreads, rating-agency yields); it is read only when the administrator opts
    in (``--include-restricted`` / ``MD_INCLUDE_RESTRICTED_SERIES``).
    """

    paths = [_CONFIGS_DIR / "fred" / "ust_yields.json"]
    if include_restricted:
        paths.append(_CONFIGS_DIR / "fred" / "restricted.json")
    return tuple(paths)


def default_ecb_config_paths() -> tuple[Path, ...]:
    # The former ``eur_swap_rates.json`` placeholder was DELETED: it mapped
    # all four ``EUR.IRS.*`` tenors to the SAME monthly EURIBOR-3M average
    # series (which resolves!), writing four identical, un-scaled junk
    # fixings per run. ``EUR.IRS.*`` stays synthetic/manual-only until a
    # real EUR swap-fixings vendor lands.
    return (
        _CONFIGS_DIR / "ecb" / "fx_reference_rates.json",
        _CONFIGS_DIR / "ecb" / "inflation_rates.json",
    )


def default_boe_config_path() -> Path:
    return _CONFIGS_DIR / "boe" / "sonia.json"


def default_boe_govt_curve_config_path() -> Path:
    return _CONFIGS_DIR / "boe" / "govt_curve.json"


def default_boe_ois_curve_config_path() -> Path:
    return _CONFIGS_DIR / "boe" / "ois_curve.json"


def default_treasury_config_paths() -> tuple[Path, ...]:
    return (
        _CONFIGS_DIR / "treasury" / "nominal_curve.json",
        _CONFIGS_DIR / "treasury" / "real_curve.json",
        _CONFIGS_DIR / "treasury" / "bill_rates.json",
    )


def default_index_close_config_paths() -> tuple[Path, ...]:
    # Keyless public index closes (opt-in ``index_closes`` source): daily
    # index-history CSVs + FRED's public graph CSV. Used as the option-sheet
    # spot fallback when an option-quote file carries no underlying bid/ask.
    return (_CONFIGS_DIR / "index_closes" / "us_indices.json",)


def load_index_close_series(path: Path) -> list[IndexCloseSeriesSpec]:
    return [
        IndexCloseSeriesSpec(
            vendor_id=str(item["vendor_id"]),
            url=str(item["url"]),
            canonical_id=str(item["canonical_id"]),
            tenor=str(item["tenor"]),
            description=str(item["description"]),
            format=str(item.get("format", "index_history")),
        )
        for item in _read_series(path)
    ]


def default_synthetic_config_paths() -> tuple[Path, ...]:
    # synthetic standing-data demo dataset. Covers the full portal
    # canonical-id vocabulary so all six products price end-to-end through
    # real resolved MD. Behind the explicit ``--source synthetic`` opt-in
    # (not in the default vendor set) so it never silently mixes into a
    # real-vendor ingest run.
    return (_CONFIGS_DIR / "synthetic" / "standing_demo.json",)


def default_synthetic_fixings_config_paths() -> tuple[Path, ...]:
    # Synthetic daily index fixings (``--source synthetic_fixings``): one value
    # per business day over the requested window, for indices without a free
    # daily publisher (Euribor). Opt-in, like the standing demo set.
    return (_CONFIGS_DIR / "synthetic" / "fixings.json",)


def load_fred_series(path: Path) -> list[FredSeriesSpec]:
    return [
        FredSeriesSpec(
            series_id=str(item["series_id"]),
            canonical_id=str(item["canonical_id"]),
            tenor=str(item["tenor"]),
            description=str(item["description"]),
            # ``percent`` (default) is normalised /100 to a decimal rate;
            # ``level`` (CPI/VIX/SOFRINDEX/MOVE index levels) is stored
            # verbatim.
            vendor_unit=str(item.get("vendor_unit", "percent")),
            frequency=str(item.get("frequency", "daily")),
        )
        for item in _read_series(path)
    ]


def load_ecb_series(path: Path) -> list[EcbSeriesSpec]:
    return [
        EcbSeriesSpec(
            flow=str(item.get("flow", "EXR")),
            series_key=str(item["series_key"]),
            canonical_id=str(item["canonical_id"]),
            tenor=str(item["tenor"]),
            description=str(item["description"]),
            base_currency=str(item.get("base_currency", "")),
            quote_currency=str(item.get("quote_currency", "")),
            # Required: a rate series added without it would otherwise be
            # stored as un-scaled percent.
            normalized_unit=str(item["normalized_unit"]),
        )
        for item in _read_series(path)
    ]


def load_boe_series(path: Path) -> list[BoeSeriesSpec]:
    return [
        BoeSeriesSpec(
            series_code=str(item["series_code"]),
            canonical_id=str(item["canonical_id"]),
            tenor=str(item["tenor"]),
            description=str(item["description"]),
        )
        for item in _read_series(path)
    ]


def load_boe_govt_curve_series(path: Path) -> list[BoeGovtCurveSeriesSpec]:
    return [
        BoeGovtCurveSeriesSpec(
            maturity_years=float(item["maturity_years"]),
            canonical_id=str(item["canonical_id"]),
            tenor=str(item["tenor"]),
            description=str(item["description"]),
        )
        for item in _read_series(path)
    ]


def load_boe_ois_curve_series(path: Path) -> list[BoeOisCurveSeriesSpec]:
    return [
        BoeOisCurveSeriesSpec(
            maturity_years=float(item["maturity_years"]),
            canonical_id=str(item["canonical_id"]),
            tenor=str(item["tenor"]),
            description=str(item["description"]),
        )
        for item in _read_series(path)
    ]


def load_synthetic_series(path: Path) -> list[SyntheticSeriesSpec]:
    return [
        SyntheticSeriesSpec(
            canonical_id=str(item["canonical_id"]),
            tenor=str(item["tenor"]),
            quote_kind=str(item["quote_kind"]),
            curve=str(item.get("curve", "")),
            description=str(item["description"]),
            level=float(item["level"]) if item.get("level") is not None else None,
            calendar=str(item.get("calendar", "TARGET")),
        )
        for item in _read_series(path)
    ]


def load_treasury_series(path: Path) -> list[TreasurySeriesSpec]:
    return [
        TreasurySeriesSpec(
            page_type=str(item["page_type"]),
            value_class_token=str(item["value_class_token"]),
            archive_column=(
                str(item["archive_column"]) if item.get("archive_column") is not None else None
            ),
            canonical_id=str(item["canonical_id"]),
            tenor=str(item["tenor"]),
            description=str(item["description"]),
        )
        for item in _read_series(path)
    ]


def _read_series(path: Path) -> list[Mapping[str, Any]]:
    """Parse ``path`` and return its ``"series"`` list as typed mappings."""

    raw = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(raw, dict):
        msg = f"Spec file {path} did not contain a JSON object at the root"
        raise TypeError(msg)
    series = raw.get("series", [])
    if not isinstance(series, list):
        msg = f"Spec file {path} 'series' must be a list, got {type(series).__name__}"
        raise TypeError(msg)
    out: list[Mapping[str, Any]] = []
    for item in series:
        if not isinstance(item, dict):
            msg = f"Spec file {path} contains a non-object entry under 'series'"
            raise TypeError(msg)
        out.append(item)
    return out
