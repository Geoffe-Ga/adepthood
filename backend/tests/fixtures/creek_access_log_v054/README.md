# Access log 0.53 / 0.54

Creek contract 0.53 adds the `access-log` capability (Creek-Vault#2210, merged
as #2259): `GET /v1/access-log?after=&limit=` answers `AccessLogResponse` --
one page of the vault's content-free, separately hash-chained access log, in
`seq` order after the cursor, at most 500 rows, and the `head` (`{seq, hash}`)
of the whole log. Each row holds `seq`, `at`, `consumer`, `tool`, `outcome`,
`returns_content`, `on_behalf_of` and `prev`, the SHA-256 of the previous
row's canonical JSON (sorted keys, no whitespace, ASCII escapes). Every route
that declares 0.53 or later also reads an optional `X-Creek-On-Behalf-Of`
header and records it on its rows. Contract 0.54 (Creek-Vault#2213, merged as
#2260) adds `operator_reason` to a row written under an operator grant, and to
no other row.

The route answers only the vault's sole configured consumer (`403
privacy_refused` otherwise); a caller declaring 0.52 or earlier is refused
with `409 incompatible_version` and is not told about the route.

These files are copied byte-for-byte from the pinned Creek-Vault commit in
`vendor.json`. The base `creek_v1` bundle and the 0.22 pin stay unchanged:
adepthood declares 0.54 on the access-log read to a vault listing it, and 0.53
to one listing only that, and only to a vault whose handshake advertises
`access-log`. Every other call keeps its own minor. Refresh this snapshot only
from a reviewed immutable commit.

The recorded SHA256 values are public artifact digests, not secrets.
