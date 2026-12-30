# A current Discord package is refused whole instead of split (#3843)

## Problem and reproduction

With a managed vault, open the Seed screen and choose a Discord data package
`.zip` requested from Discord in 2024 or later. Expected (#3841): "Opening … on
this device", then the conversations go over in parts. Actual: one row,
"Too large for where your Corpus is kept, so nothing was stored", and
`0 landed · 1 failed`. Reported on iOS Safari on 2026-11-28 with an 8.4 MB
package, after the #3841 frontend was deployed.

## Root cause

`frontend/src/features/Seed/splitSeedExport.ts` found a package's channels
only through `DISCORD_ENTRY`, whose folder segment was the literal
`messages/`. Discord's package has named its top-level folders `Account/`,
`Activity/`, `Messages/` and `Servers/` since 2024; the reported package holds
805 `Messages/c<id>/messages.json` and no lowercase `messages/`. `planDiscord`
therefore found nothing, `planArchive` returned `null`, and the zip was left as
chosen. At 8.4 MB it is over the managed vault's 1 MiB request ceiling, so the
ordinary size rule refused it. The file names inside each channel folder are
still lowercase (`messages.json`, `channel.json`).

## Contributing factors

- Every Discord fixture (unit tests and the
  `seed-large-export.browser.e2e.test.ts` journey) was hand-built with lowercase
  `messages/`, copied from Creek's ingestor docs rather than from a real
  package.
- Creek's own ingestor makes the same assumption (`source_path / "messages"`).
  It passes on macOS, whose default file system ignores case, so local runs
  against a real package never showed it.

## Fix

The folder segment is now `[Mm]essages`. Parts are still written under
lowercase `messages/`, the layout Creek's Discord ingestor reads, so a part
from either generation of package ingests the same way.

## Verification

- A new unit test builds the current layout (`Account/`, `Activity/`,
  `Messages/c<id>/…`). It fails before the fix with `Received: null` and passes
  after it.
- With the reporter's own package, unfixed returns `null`. Fixed, it gives 16
  parts, the largest 689,923 bytes against a 716,800-byte cap. Creek's
  `extract_archive` plus `detect_export_type` read every part as `discord`, finding
  817 channel files.

## Prevention

Build export fixtures from a real export's directory listing. Name the export's
date in the fixture, so a format change shows up as a new fixture rather than a
silent miss.
