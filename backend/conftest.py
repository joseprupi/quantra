"""Workspace-wide pytest setup.

The hermetic suites must not read a developer's ``backend/.env`` (it may
point at a real Postgres, a live engine, or switch the auth bypass on).
Settings skip the file when ``QUANTRA_IGNORE_DOTENV`` is set; it is set here,
before any test module builds a settings object. Live / database suites
still take their DSNs from explicitly exported environment variables.
"""

from __future__ import annotations

import os

os.environ.setdefault("QUANTRA_IGNORE_DOTENV", "1")
