# Classification scope 0.40

Creek contract 0.40 lets `POST /v1/classifications` carry `journal_external_ids`
(Creek-Vault#2182): 1 to 100 of the writer's own journal ids, the ids each
journal write used as its `external_id`. The pass visits only those entries'
fragments, through Creek's journal ledger, and walks nothing else.

These files are copied byte-for-byte from the pinned Creek-Vault commit in
`vendor.json`. The base `creek_v1` bundle and the 0.22 pin stay unchanged:
adepthood declares 0.40 on the scoped classification only, and only to a vault
whose handshake lists 0.40 in `supported_contract_minors`. A vault without 0.40
is asked nothing, so a Finish there classifies nothing (#3859).
