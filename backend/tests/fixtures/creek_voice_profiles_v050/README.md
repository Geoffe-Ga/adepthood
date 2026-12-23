# Voice profiles 0.50

Creek contract 0.45 (Creek-Vault#2153, merged as #2225) adds the
`voice-profiles` capability: `POST /v1/voice-profiles` takes no body and
answers `202` with a durable job handle
(`schemas/JobAcceptedResponse.schema.json`). The job runs the two halves
`creek report --type voice` runs -- the per-register profiles under
`07-Voice/` and the register samples under `07-Voice/Register-Samples/`,
pruning the copies whose fragment left the corpus -- and
`GET /v1/jobs/{job_id}` serves its result as the counts-only
`VoiceProfilesResponse` (`profiles`, `samples_written`, `samples_removed`;
`schemas/VoiceProfilesResponse.schema.json`,
`schemas/JobStatusResponse.schema.json`, `examples/voice-profiles/success.json`).

Contract 0.50 (Creek-Vault#2161, merged as #2234) makes the pass a model's
judgment: the hand-weighted exemplar ranking and the keyword metaphor and
rhetoric lists 0.45 still ran are deleted, and a pass no model could judge
fails `inference_unavailable`. A vault listing 0.45 to 0.49 still runs those
keyword stand-ins, so adepthood offers the voice rung only to a vault whose
handshake advertises `voice-profiles` **and** lists 0.50
(`examples/capabilities/success.json`), and declares 0.50 on the submit (#3816).
It relays no provider key on this route.

These files are copied byte-for-byte from the pinned Creek-Vault commit in
`vendor.json`. The base `creek_v1` bundle and the 0.22 pin stay unchanged.
Refresh this snapshot only from a reviewed immutable commit.

The recorded SHA256 values are public artifact digests, not secrets.
