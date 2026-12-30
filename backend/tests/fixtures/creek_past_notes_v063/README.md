# Past notes on reflections 0.63

Creek contract 0.63 (Creek-Vault#2288) lets a reflection name the past notes it
draws on. `ReflectionNote.past_note` (`PastNoteReference`) carries the vault's
fragment id, the caller's own journal id when the note is an entry it wrote,
the title, the day, why it was read beside the entry, and a quote Creek checked
against that note. `ReflectionResponse.past_notes_unavailable` says the vault
could not look past notes up. `ReflectionRequest.journal_external_id` names the
entry being reflected on, beside `content`. A caller declaring a minor below
0.63 is sent neither response field and is refused if it sends the id.

These files are copied byte-for-byte from the pinned Creek-Vault commit in
`vendor.json`. The base `creek_v1` bundle and the 0.22 pin stay unchanged:
adepthood declares 0.63 on the reflection call only, and only to a vault whose
handshake lists 0.63 in `supported_contract_minors`. Refresh this snapshot only
from a reviewed immutable commit.

The recorded SHA256 values are public artifact digests, not secrets.
