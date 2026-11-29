"""HTTP details shared by the network connectors."""

from __future__ import annotations

import os
from typing import Final

# Neutral User-Agent. An administrator can add a contact address (URL or e-mail)
# through ``MD_INGESTER_CONTACT``; it is then sent as
# ``quantra-md-ingester/1.0 (+<contact>)``, the form public data hosts ask
# automated clients to use.
_USER_AGENT_BASE: Final[str] = "quantra-md-ingester/1.0"


def user_agent() -> str:
    """The User-Agent sent to public data hosts (contact only when configured)."""

    contact = os.environ.get("MD_INGESTER_CONTACT", "").strip()
    return f"{_USER_AGENT_BASE} (+{contact})" if contact else _USER_AGENT_BASE


__all__ = ["user_agent"]
