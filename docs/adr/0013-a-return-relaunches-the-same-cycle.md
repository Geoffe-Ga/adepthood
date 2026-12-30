# ADR 0013: A finished Return relaunches the same cycle at Beige

- **Status:** Accepted
- **Date:** 2026-12-04
- **Issue:** [#3952](https://github.com/Geoffe-Ga/adepthood/issues/3952)
- **Related:** [#3948](https://github.com/Geoffe-Ga/adepthood/issues/3948)
  (the Return mode epic), [#3954](https://github.com/Geoffe-Ga/adepthood/issues/3954)
  (the anytime Restart, which reuses the same relaunch),
  [#1331](https://github.com/Geoffe-Ga/adepthood/issues/1331) (the checkpoint
  Beige), [#2894](https://github.com/Geoffe-Ga/adepthood/issues/2894)
  (retained cycle anchors), [#3723](https://github.com/Geoffe-Ga/adepthood/issues/3723)
  (one row per pass)

## Context

Finishing the five-week Return offers to begin the course again at Beige. The
owner decided on the decision sheet `2026-12-03-return-mode` that this happens
on completion, and only when the person accepts. They also decided that it
lands on Beige of the checkpoint the person is in. In cycle 2 that reads
"Stage 11", not "Stage 21".

The program calendar has one anchor per cycle. `program_started_at` is the
live cycle's start. Each earlier cycle's start is kept on `past_cycle_anchors`
(`domain/cycle_calendar.py`). Reviews, prompt weeks and the Stats overview all
window a cycle against its anchor. Begin-again and a scaffolding re-run treat
every new pass as a new cycle (`domain/pass_rescaffold.py`,
`loop_to_next_cycle`), which keeps each cycle's anchor intact.

Starting stage 1 again inside the same cycle therefore has to move that
cycle's anchor. Three options were put to the owner on 2026-12-04:

1. Keep the cycle and re-anchor it to the relaunch day.
2. Loop to a new cycle, as begin-again does. The person would see "Stage 21".
3. Keep the cycle and teach every calendar reader a second anchor for the
   outgoing stretch. This means a schema change across the review, prompt and
   Stats readers.

## Decision

Option 1. `POST /metta-return/arc/relaunch` calls
`domain.pass_rescaffold.relaunch_in_cycle`. That function:

- keeps `cycle_number` and `past_cycle_anchors`;
- moves `program_started_at` and `stage_started_at` to now;
- returns the record to stage 1;
- closes the running `programpass` row the day before, with the stage and week
  it reached;
- opens a new pass today with origin `metta_return`.

It holds the Course drip mark first (#3744), and it never writes
`highest_stage_reached`. The anytime Restart (#3954) uses the same function
with its own origin.

## Consequences

- The person sees Beige of their checkpoint, as decided. The cycle count does
  not change, and eligibility for another Return holds, because it reads
  `highest_stage_reached`, which a relaunch never lowers.
- Reviews and prompt answers written earlier in the same cycle are windowed
  against the relaunched calendar. A week-5 review from before the relaunch is
  shown under the new week 5. This is the same behaviour the first-cycle
  program-start re-pick already has (`reanchor_program`). It is accepted, not
  accidental.
- The outgoing stretch is still recorded. Its pass row keeps the days it ran
  and how far it got, so the Stats pass ribbons (#3745, #3746) show both the
  outgoing pass and the relaunch.
- If a later need calls for the outgoing stretch's own review windows, option
  3 remains open. The pass rows already hold the dates it would need.
