# Praxis pages 0.49

Creek contract 0.49 adds the `praxis` capability (Creek-Vault#2184, merged as
#2232): `GET /v1/praxis` answers `PraxisListResponse` -- the `04-Praxis` pages
the declared ceiling admits, at most 100, by cadence then title, and
`keyword_derived`, how many of them carry a judgment that is not provably the
model's -- and `GET /v1/praxis/{praxis_id}` answers `PraxisPageResponse`, one
page's listing fields and its markdown body. Each source names the caller's
own journal entry in `external_id` only when the caller upserted that entry;
otherwise it is `null`.

A missing, ambiguous, opaque or above-ceiling id is the same `403
privacy_refused`, a malformed id is `422`, and no vault or a read fault is
`503`. A caller declaring 0.48 or earlier is refused with `409
incompatible_version` and is not told about the routes.

These files are copied byte-for-byte from the pinned Creek-Vault commit in
`vendor.json`. The base `creek_v1` bundle and the 0.22 pin stay unchanged:
adepthood declares 0.49 on the two praxis reads only, and only to a vault whose
handshake both advertises `praxis` and lists 0.49 in
`supported_contract_minors`. Every other call keeps its own minor. Refresh this
snapshot only from a reviewed immutable commit.

The recorded SHA256 values are public artifact digests, not secrets.
