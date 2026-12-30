# Clustering stages as jobs 0.55

Creek contract 0.55 lets `POST /v1/links` admit `eddies` and `threads` as
durable jobs, as it already admitted `embeddings`. A submit that declares 0.55
is answered `202` with a `JobAcceptedResponse`, and the job is read through
`GET /v1/jobs/{job_id}` like classification and embedding preparation. A
submit that declares an older minor is still answered inline with a
`LinkResponse`.

These files are copied byte-for-byte from the pinned Creek-Vault commit in
`vendor.json`. The base `creek_v1` bundle and the 0.22 pin stay unchanged:
adepthood declares 0.55 on a clustering submit only when a vault's handshake
lists it in `supported_contract_minors`, and keeps 0.22 everywhere else
(#3995). Refresh this snapshot only from a reviewed, immutable commit.

The recorded SHA256 values are public artifact digests, not secrets.
