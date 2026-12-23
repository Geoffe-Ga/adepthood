# Bell recordings

The five bells the practice screens ring. Every one is a recording from
[Freesound](https://freesound.org/) released under
[CC0 1.0 Universal](https://creativecommons.org/publicdomain/zero/1.0/): free to
use, change and ship, commercially included, with no fee and no attribution
required. They are credited here anyway, because their makers deserve it.

Each licence was read on the sound's own Freesound page on 2026-12-13. The
files were downloaded by the owner on 2026-12-23 and checked against the sizes
and lengths those pages list.

## Processing

The same steps for every bell, nothing more:

- Leading silence before the strike is removed (at most half a second), so a
  bell rings on time. The ring itself is never shortened: each file is the
  full recording.
- Levels are matched so the loudest moment of every bell measures about
  -18 LUFS (EBU R128 momentary), so switching bells does not make a session
  louder or quieter. No bell is boosted past -3 dBFS true peak.
- A 5 ms fade in and a short fade out at the very end, so playback can never
  start or stop on a click. The Tibetan bell recording was ended by its author
  while still ringing, so its fade out is 2 s long instead of 0.25 s.
- The singing bowl's strike passes through a peak limiter, which trims one
  transient spike so the bowl can sit at the same level as the others.
- The meditation bell gets a declick pass for one faint tick deep in its tail.
- Encoded as MP3, 44.1 kHz: 128 kbps stereo, except the meditation bell,
  which was recorded in mono and stays 96 kbps mono.

## `meditation-bell.mp3`

- Freesound: "Bell Meditation.mp3" by fauxpress
- Page: https://freesound.org/people/fauxpress/sounds/42095/
- Licence: CC0 1.0
- Rings in the app as: "Meditation bell" (default start bell)

## `tibetan-bell.mp3`

- Freesound: "BELL 01" by ganapataye, from the "Tibetan bells" pack
- Page: https://freesound.org/people/ganapataye/sounds/390202/
- Licence: CC0 1.0
- Rings in the app as: "Tibetan bell" (default interval bell)

## `tingsha.mp3`

- Freesound: "Tingsha Cymbal" by steffcaffrey
- Page: https://freesound.org/people/steffcaffrey/sounds/435074/
- Licence: CC0 1.0
- Rings in the app as: "Tingsha" (default halfway bell)

## `gong.mp3`

- Freesound: "Gong (gong_hit_ff.wav)" by sgossner, performed by Sam Gossner,
  from the Versilian Studios Chamber Orchestra 2 Community Edition library
- Page: https://freesound.org/s/375530/
- Licence: CC0 1.0
- Rings in the app as: "Gong"

## `singing-bowl.mp3`

- Freesound: "Tibetan bowl_right hit.wav" by dersinnsspace
- Page: https://freesound.org/s/417116/
- Licence: CC0 1.0
- Rings in the app as: "Singing bowl" (default end bell)
