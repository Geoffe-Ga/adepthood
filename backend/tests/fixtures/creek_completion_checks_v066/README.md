# Completion checks 0.66

Creek contract 0.66 (Creek-Vault#2392, merged as #2491) adds the
`completion-checks` capability: `POST /v1/completion-checks` reads one entry
beside the habits and practices the caller tracks and answers which of them the
writer says they did, each hit resting on the writer's own words
(`schemas/CompletionCheckRequest.schema.json`,
`schemas/CompletionCheckResponse.schema.json`,
`examples/completion-checks/success.json`). A model decides or the vault refuses:
`not_checked` is the vault's care guard keeping the entry from a model, and no
rule stands in for one.

Adepthood asks only a vault whose handshake advertises `completion-checks`
**and** lists 0.66 (`examples/capabilities/success.json`), declares 0.66 on the
call, and relays the writer's own provider key to a vault that advertises its
vendor (#4159).

These files are copied byte-for-byte from the pinned Creek-Vault commit in
`vendor.json`. The base `creek_v1` bundle and the 0.22 pin stay unchanged.
Refresh this snapshot only from a reviewed immutable commit.

The recorded SHA256 values are public artifact digests, not secrets.
