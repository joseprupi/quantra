"""Former name of ``seed_reference_entities.py``; kept so existing commands work.

Runs ``seed_reference_entities.py`` (same arguments, same environment). Use
the new name in new deployments; this file will be removed in a later
release.
"""

from __future__ import annotations

import runpy
import sys
from pathlib import Path

if __name__ == "__main__":
    target = Path(__file__).with_name("seed_reference_entities.py")
    sys.argv[0] = str(target)
    runpy.run_path(str(target), run_name="__main__")
