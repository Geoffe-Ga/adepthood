"""Which route a vault says answered: ``inference_source`` and ``split_route``.

``inference_source`` (contract 0.19) names one route per answer. A classification
pass can use two: when the named route may not see ``intimate`` content, the
vault sends ``intimate`` fragments to its own model, and ``split_route``
(contract 0.61) says so. The values travel on the results in
:mod:`domain.creek_vault`; what they may say, and what each is evidence of, is
here.

On a pass, read the two together. ``inference_source`` is the route ``open`` and
``personal`` fragments used. ``split_route`` is ``True`` when any fragment went
elsewhere and ``False`` when none did; ``None`` means the vault did not say --
it is older, or the job was recorded before 0.61 -- and never means ``False``.
Nothing stores or shows either for a pass yet.
"""

from __future__ import annotations

import re
from typing import Final

from domain.creek_vault import VaultKeyProvider

#: The first Creek minor whose finished classification job says whether the pass
#: used a second route (``split_route``, Creek-Vault#1921). Declared on the job
#: poll only, and only to a vault whose handshake lists it.
SPLIT_ROUTE_SINCE_MINOR: Final = "0.61"

#: Creek's published ``inference_source`` vocabulary (contract 0.19,
#: Creek-Vault ADR-0016): the shared pool, an attested pool vendor, a writer's
#: request key, or the vault's own local model. Matched whole, so a trailing newline is no value.
INFERENCE_SOURCE_PATTERN: Final = re.compile(
    r"(?:local|pool:creek|pool:attested:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?"
    r"|request_key:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)"
)

#: The prefix of the one receipt that says a writer's relayed key paid.
REQUEST_KEY_SOURCE_PREFIX: Final = "request_key:"


def spent_request_key(inference_source: str | None) -> VaultKeyProvider | None:
    """Return the vendor whose writer key the vault reports spending, else ``None`` (#3483).

    ``request_key:<vendor>`` is the vault's own receipt that the request-scoped
    key it was handed paid for this answer. Every other route -- the shared
    pool, an attested pool, a local model, no receipt at all, or a vendor this
    app never relays -- spent no writer key, so it answers ``None``. A key's
    prefix and a handshake's advertisement are *not* this evidence: both are
    known before the dial, and neither says the key was used.
    """
    if inference_source is None or not inference_source.startswith(REQUEST_KEY_SOURCE_PREFIX):
        return None
    vendor = inference_source.removeprefix(REQUEST_KEY_SOURCE_PREFIX)
    known = {provider.value: provider for provider in VaultKeyProvider}
    return known.get(vendor)
