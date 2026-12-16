# Upload bundles 0.58

Creek contract 0.58 (Creek-Vault#2309, merged as #2315) adds the
`upload-bundle` capability: `POST /v1/upload-bundles` takes one ZIP of loose
documents and a list of declared members, and files each member exactly as a
lone `POST /v1/uploads` of that member would have been.

- The request carries `content_base64`, `tier`, an optional `timestamp`, and
  1 to 500 `members`, each a `path` inside the ZIP and its own `external_id`
  (`schemas/UploadBundleRequest.schema.json`,
  `schemas/UploadBundleMember.schema.json`). There is no `if_exists`.
- The answer is one row per declared member, in declared order: `created`,
  `updated`, `unchanged`, `refused` with the code a lone upload would have
  answered, or `deferred` when the bundle's time budget ran out before the
  member started (`schemas/UploadBundleResponse.schema.json`,
  `schemas/UploadBundleMemberResult.schema.json`,
  `examples/upload-bundle/success.json`).
- A ZIP that is unreadable or does not hold exactly the declared members is
  refused whole with `422 invalid_request`, and a busy vault answers
  `503 temporarily_unavailable` (`retry-policy.json`,
  `schemas/ErrorEnvelope.schema.json`).
- The handshake lists `upload-bundle` and `0.58`
  (`examples/capabilities/success.json`).

These files are copied byte-for-byte from the pinned Creek-Vault commit in
`vendor.json`. The base `creek_v1` bundle and the 0.22 pin stay unchanged:
adepthood declares 0.58 only on a bundle upload, and sends one only to a vault
whose handshake advertises `upload-bundle` and lists 0.58 in
`supported_contract_minors`. Refresh this snapshot only from a reviewed
immutable commit.

The recorded SHA256 values are public artifact digests, not secrets.
