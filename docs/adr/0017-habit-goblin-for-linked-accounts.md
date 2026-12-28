# ADR 0017: Habit Goblin shows a linked account's Adepthood habits, at the address it already has

- **Status:** Accepted (by the owner, 2026-12-28: one address, and the permission design)
- **Date:** 2026-12-28
- **Issues:** [#4184](https://github.com/Geoffe-Ga/adepthood/issues/4184),
  [#4185](https://github.com/Geoffe-Ga/adepthood/issues/4185),
  [#4186](https://github.com/Geoffe-Ga/adepthood/issues/4186); answers
  [#4069](https://github.com/Geoffe-Ga/adepthood/issues/4069)
- **Related:** [ADR 0014](0014-habit-goblin-contract-boundaries.md),
  [ADR 0016](0016-sign-in-own-or-clerk.md). Takes the place of the record
  proposed in pull request
  [#4035](https://github.com/Geoffe-Ga/adepthood/pull/4035), which was not
  merged.

## Context

Habit Goblin is one of the Workshop's connectors. People sign in to it with
their Workshop account and it keeps habits of its own. Adepthood keeps habits
too, and since ADR 0016's first phase an Adepthood account can be linked to a
Workshop account. The owner linked theirs and expected Habit Goblin to show their
Adepthood habits. It did not.

The earlier proposal gave Habit Goblin a second address, where people would sign
in with Adepthood instead. It worked without shared identity, and it left one
person with two Habit Goblin connectors holding two lists. ADR 0016 named the
alternative and its two open questions: whose word does Adepthood take when it
issued no token, and where do consent and Stop live?

## Decision

**One address.** The connector people already have serves Adepthood's habits to
those who linked their account and allowed it, and its own list to everybody
else.

### Whose word Adepthood takes

The Workshop account service's (`creekmasons-auth`), and not Habit Goblin's.

Every time Habit Goblin is used it already asks the account service whether the
person's token is good. The answer now also carries a **note**: a JWT, signed
with the account service's ES256 key, that names the Clerk user, the audience
`adepthood:habits`, the party `habit-goblin`, the Clerk instance and the approved
scopes, and that is good for sixty seconds. Habit Goblin passes it on; Adepthood
checks it against the account service's published keys
(`services/workshop_assertions.py`) and finds the account that Clerk user is
linked to.

- No secret is shared by any two of the three services.
- Habit Goblin cannot make a note. If it were taken over, it could use the notes
  of people while they are using it, for a minute each, and only for habits.
- The note opens nothing else here, and no other token opens these routes. Its
  `typ`, audience and algorithm each keep it apart from a Workshop session.

### Consent and Stop

**One switch** in Settings, under the linked Workshop account: "Habit Goblin". It
is off until its owner turns it on, only a signed-in Adepthood session can turn it
on, and it is read on every call, so off means off at the next request. It is
stored on the link itself (`authidentity.habits_allowed_at`), so unlinking ends
it and linking again starts from off.

Linking is not permission. People linked their accounts before this existed.

### Whose records, whose rules

Adepthood's, as ADR 0014 D1 has it. `/agents/habits/*` reads the list the app
shows and records through the app's own check-in path, so streaks, grit levels,
weekly goals, retries and the day window have one implementation. The day is the
one `occurred_at` falls on in the account's own time zone.

Habit Goblin can look and record. Creating, editing, pausing, reviewing and
reminders stay in the app, and Habit Goblin says so.

**Nothing moves.** A person's own Habit Goblin list is set aside while the switch
is on, and is there again when it is off. When Adepthood cannot be reached, Habit
Goblin says so instead of showing the other list, because recording on the wrong
one would lose the record from where the person looks for it.

## Alternatives

| Option | Why not |
| --- | --- |
| A second address with Adepthood's own sign-in (proposed in #4035) | Two connectors with the same name, and two lists, for one person. |
| A secret shared by Habit Goblin and Adepthood | Whoever holds it can act for every linked person at any time. |
| Adepthood checks the person's Workshop token itself | That token was issued to Habit Goblin's address, and passing it on is what audiences exist to prevent. |
| Copy habits into Habit Goblin | Two sets of records to reconcile, and a copy that outlives the permission. |
| Treat linking as consent | People linked for signing in, before this existed. |

## Consequences

- Adepthood trusts a second issuer. `WORKSHOP_ASSERTION_ISSUER_URL` names it, and
  unset, the default, everything here is off.
- The account service's key lives in its own store and is made on first use. If
  it is lost a new one is made, and notes work again within the key cache's
  lifetime, a few minutes.
- Everybody's calls reach Adepthood from Habit Goblin's one address, so the
  floors every address meets are wider for these paths (`rate_limit.py`), and the
  budget that matters is each account's own. The overall 600 requests a minute per
  address and worker still holds. That is a few hundred tool calls a minute for
  all of Habit Goblin, far above its use today; past it people are told to try
  again.
- When the account service is down nobody can use Habit Goblin at all, as today.
  Nothing in the app depends on it.
- A note outlives a revoked Workshop invitation by up to a minute. The switch
  does not have that delay.
- The habit half of #4035 (`/agents/habits/*`) lives on in this change. Its
  sign-in half, and Habit Goblin pull request
  [#44](https://github.com/rubotpaul-assistant/habit-goblin/pull/44), are not
  needed.
