# Staged uploads 0.59

Creek contract 0.59 (Creek-Vault#2129, merged as #2323) stages an upload that
meets a busy vault instead of refusing it:

- `POST /v1/uploads`, declared at 0.59, answers a vault whose content lock is
  held with `202 {status: "staged", tier_ceiling, external_id, job_id}`
  (`schemas/UploadStagedResponse.schema.json`; the 202 bodies together are
  `schemas/UploadAcceptedResponse.schema.json`). A caller below 0.59 is
  answered `503 temporarily_unavailable` as before.
- `GET /v1/jobs/{job_id}` reports the outcome
  (`schemas/JobStatusResponse.schema.json`): on `succeeded`, `result` is the
  `UploadResponse` the upload would have answered; on `failed`,
  `failure_code` is one of `privacy_refused`, `document_exists`,
  `unsupported_source`, `invalid_request` or `purged`, or `null` for a fault.
- The handshake lists 0.59 in `supported_contract_minors`
  (`examples/capabilities/success.json`).

These files are copied byte-for-byte from the pinned Creek-Vault commit in
`vendor.json`. The base `creek_v1` bundle and the 0.22 pin stay unchanged:
adepthood declares 0.59 on a single-file upload, and on the job poll that
follows a staged one, only to a vault whose handshake lists 0.59. Refresh this
snapshot only from a reviewed immutable commit.

The recorded SHA256 values are public artifact digests, not secrets.
