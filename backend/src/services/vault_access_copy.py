"""Every word "Who has read your Corpus" puts in front of a writer (#3886).

The list names who read the writer's Corpus in plain words and never in the
vault's own identifiers: a stamp or a session id is a key looked up here or in
:mod:`services.vault_agent_activity_copy`, and a key that matches nothing gets
a generic phrase there. An operator grant's reason is Creek's closed set, so
each member has one phrase and nothing else can reach the screen.
"""

from __future__ import annotations

from types import MappingProxyType
from typing import Final

from domain.vault_access_log import VaultOperatorReason

#: The app, serving a request this writer's own session made.
ACCESS_YOU: Final = "You, through the app"

#: The app, on its own schedule: a sort, a re-send, a recovery pass.
ACCESS_BACKGROUND: Final = "Adepthood, in the background"

#: An operator grant the writer gave, or a support request they did not decline.
ACCESS_SUPPORT: Final = "Adepthood support, with your permission"

#: An operator grant opened for a security incident.
ACCESS_SECURITY: Final = "Adepthood, security incident"

#: An operator grant whose row arrived without a reason (a vault before 0.54).
ACCESS_OPERATOR: Final = "Adepthood support"

#: Each grant reason, as the writer reads it beside the row.
REASON_LABELS: Final = MappingProxyType(
    {
        VaultOperatorReason.OWNER_REQUESTED_SUPPORT: "You asked for help",
        VaultOperatorReason.OWNER_DATA_RECOVERY: "You asked to recover your writing",
        VaultOperatorReason.SECURITY_INCIDENT: "A security incident",
    }
)

#: Who read under each grant reason.
GRANT_READERS: Final = MappingProxyType(
    {
        VaultOperatorReason.OWNER_REQUESTED_SUPPORT: ACCESS_SUPPORT,
        VaultOperatorReason.OWNER_DATA_RECOVERY: ACCESS_SUPPORT,
        VaultOperatorReason.SECURITY_INCIDENT: ACCESS_SECURITY,
    }
)
