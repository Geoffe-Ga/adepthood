# Upload `if_exists` 0.57

Creek contract 0.57 (Creek-Vault#2308, merged as #2315) lets one document
upload say what happens when its `external_id` already holds a different
document:

- `POST /v1/uploads` takes an optional `if_exists`, `replace` or `refuse`
  (`schemas/UploadRequest.schema.json`). Absent means `replace`, which is what
  every upload did before 0.57.
- `refuse` answers `409 document_exists`, terminal, and writes nothing
  (`retry-policy.json`, `schemas/ErrorEnvelope.schema.json`). A first upload
  still answers `created` and identical bytes `unchanged`
  (`examples/upload/success.json`).
- A caller declaring a minor below 0.57 that sends `if_exists`, either value,
  is refused `invalid_request`.

The merge that shipped 0.57 also shipped 0.58 (upload bundles), so the
snapshot's manifest is the 0.58.0 bundle. Adepthood reads only the 0.57 field.

These files are copied byte-for-byte from the pinned Creek-Vault commit in
`vendor.json`. The base `creek_v1` bundle and the 0.22 pin stay unchanged:
adepthood declares 0.57 on an upload only when it sends `if_exists`, and sends
it only to a vault whose handshake lists 0.57 in `supported_contract_minors`.
Every other call keeps its own minor. Refresh this snapshot only from a
reviewed immutable commit.

The recorded SHA256 values are public artifact digests, not secrets.
