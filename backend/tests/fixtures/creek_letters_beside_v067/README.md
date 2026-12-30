# What a letter is read beside 0.67

Creek contract 0.67 (Creek-Vault#2531) lets a letter request bring the caller's
course, one piece for each place on its map (`LetterRequest.course`,
`LetterCourseNote`), the caller's own journal id for the entry
(`journal_external_id`), and whether the caller's screen flagged the entry
(`care`). `LetterResponse.past_notes` (`LetterPastNote`) then names every past
note the letter was shown, by the vault's fragment id and, when the note is an
entry the caller wrote, by the caller's own journal id. A caller declaring a
minor below 0.67 is not sent the response field and is refused if it sends a
request field.

These files are copied byte-for-byte from the pinned Creek-Vault commit in
`vendor.json`. The base `creek_v1` bundle and the 0.22 pin stay unchanged:
adepthood declares 0.67 on the letter call only, and only to a vault whose
handshake lists 0.67 in `supported_contract_minors`. Refresh this snapshot only
from a reviewed immutable commit.

The recorded SHA256 values are public artifact digests, not secrets.
