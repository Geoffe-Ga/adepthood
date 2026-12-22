# A classification pass that used two routes 0.61

Creek contract 0.61 adds `split_route` to the classification result inside
`GET /v1/jobs/{job_id}`. `inference_source` names one route for the whole pass.
When that route may not see `intimate` content (the shared pool, a cloud key, a
writer's key), `intimate` fragments go to the vault's own model instead.
`split_route` is `true` when a pass did that and `false` when it did not. The
key is absent for a caller declaring an older minor and on a job recorded
before 0.61.

These files are copied byte-for-byte from the pinned Creek-Vault commit in
`vendor.json`. adepthood declares 0.61 on the job-status read only when a
vault's handshake lists it, and keeps 0.22 everywhere else (Creek-Vault#1921).
Refresh this snapshot only from a reviewed, immutable commit.

The recorded SHA256 values are public artifact digests, not secrets.
