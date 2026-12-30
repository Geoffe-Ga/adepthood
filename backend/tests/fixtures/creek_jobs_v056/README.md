# Job failure code `interrupted` 0.56

Creek contract 0.56 adds `interrupted` to the closed `JobFailureCode`
vocabulary of `GET /v1/jobs/{job_id}`. A job that a process restart, a deploy
or a Machine stop cut off more often than the vault resumes one ends `failed`
with `failure_code: "interrupted"`. A job a restart cut off is re-queued when
the vault next starts, so it reads `queued` and is still going. The work an
interrupted pass finished is kept, and a resubmit continues from it. A caller
declaring an older minor is served `null` for the same failure.

These files are copied byte-for-byte from the pinned Creek-Vault commit in
`vendor.json`. adepthood declares 0.56 on the job-status read only when a
vault's handshake lists it, and keeps 0.22 everywhere else (#3995). Refresh
this snapshot only from a reviewed, immutable commit.

The recorded SHA256 values are public artifact digests, not secrets.
