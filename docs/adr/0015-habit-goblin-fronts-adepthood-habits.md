# ADR 0015: Habit Goblin is an MCP front door to Adepthood's habits, and Adepthood signs the person in

- **Status:** Proposed (awaiting the owner's yes)
- **Date:** 2026-12-18
- **Issue:** [#4024](https://github.com/Geoffe-Ga/adepthood/issues/4024) (epic)
- **Related:** [ADR 0014](0014-habit-goblin-contract-boundaries.md) (amended
  here), Habit Goblin
  [ADR 0001](https://github.com/rubotpaul-assistant/habit-goblin/blob/main/docs/adr/0001-service-boundary.md)
  (superseded in part), Habit Goblin
  [ADR 0002](https://github.com/rubotpaul-assistant/habit-goblin/blob/main/docs/adr/0002-adepthood-accounts-use-adepthood-records.md)
  (the same decision, told from that side), Habit Goblin epic
  [#33](https://github.com/rubotpaul-assistant/habit-goblin/issues/33)

## Context

The owner wants one experience: connect Habit Goblin from an assistant, sign in
with the Adepthood account, and have a completion logged there show up in the
Adepthood app's Habits, streak included. No second account and no second habit
list.

What the code says today (read on 2026-12-18):

1. **Adepthood does not sign anyone in through Gumroad.** Gumroad is a purchase
   check at account creation: `POST /auth/signup` and the Google and Apple
   routes verify a licence key (`integrations/gumroad.py`) and bind the sale to
   one account (`models/license_binding.py`). After that a person signs in with
   email and password, Google or Apple (`routers/auth.py`). The account is the
   `user.id` integer. It is stable, and it is what "my Adepthood account" means.
2. **Adepthood is already an OAuth 2.1 authorization server.** It was built for
   vault agents (#3532, #3533): metadata, dynamic and metadata-document client
   registration, PKCE, a consent page, ES256 access tokens that live ten
   minutes, rotating refresh tokens, revocation, and a list of connected agents
   in Settings (`routers/oauth.py`, `routers/oauth_tokens.py`,
   `services/oauth_authorization.py`, `services/oauth_tokens.py`). Today it
   issues tokens for one kind of resource, a person's own vault, with `vault:*`
   scopes.
3. **Adepthood's habits live in PostgreSQL** as `Habit` → three tiered `Goal`
   rows → one `GoalCompletion` per goal per local day. One service records a
   completion for the app and the journal alike (`services/checkin.py`), with
   an `Idempotency-Key` receipt (`models/goal_completion_idempotency.py`) and
   the account's own time zone.
4. **Habit Goblin's Workshop deployment keeps its own records.** `gateway.py`
   sends each Clerk token to the shared account app, then runs the tools
   against a SQLite file kept per Clerk account. The owner's list there is
   empty.
5. **Two accepted decisions disagree.** ADR 0014 D1 says Adepthood is
   authoritative and the MCP surface is an adapter over it. Habit Goblin's
   ADR 0001, accepted the same day, says Habit Goblin is the system of record
   and Adepthood is a thin client. The code followed the second: #4007 added a
   client and a `/habit-goblin/*` proxy that treat Habit Goblin as the record
   (`services/habit_goblin_client.py`, `routers/habit_goblin.py`). It is off in
   production (`HABIT_GOBLIN_URL` unset), and the Workshop deployment does not
   run the HTTP API it calls.

## Options

### Where the habits live

| | A. Habit Goblin fronts Adepthood | B. Adepthood serves MCP itself | C. Shared identity first |
| --- | --- | --- | --- |
| What it is | Habit Goblin's gateway gains a second address. Its tools call a small Adepthood API. Workshop testers keep SQLite. | Adepthood adds an MCP endpoint. Habit Goblin is not involved. | Adepthood moves to the shared Clerk sign-in, then A or B. |
| Effort | Medium. Two repositories and one new route on the site. | Smallest. One repository. | Largest. Every Adepthood account and sign-in screen moves. |
| Risk | One network hop per tool call. Habit's `gateway.py` stops being identical to the other goblins'. | The agent-facing surface joins Adepthood's trusted code and its long CI, which Habit Goblin's ADR 0001 set out to avoid. | A sign-in migration for paying users, to solve a problem one connector has. |
| Who holds the data | Adepthood, for Adepthood accounts. Habit Goblin, for Workshop testers. | Adepthood. | Unchanged by itself. |
| Sign-ins the owner sees | One (Adepthood). | One (Adepthood). | One, after the migration. |
| What changes for other goblin users | Nothing. Their address, sign-in and data are untouched. | Nothing. | Their sign-in app gains a large tenant. |

### Who signs the person in

| | Adepthood is the OAuth server | Gumroad on the shared account app | One-time link |
| --- | --- | --- | --- |
| What it is | The new address names Adepthood as its authorization server. | `auth.geoffe-gallinger.com` gains "Sign in with Gumroad". | Sign in with Clerk as today, then link Adepthood once. Habit Goblin stores a revocable Adepthood token. |
| Moving parts | A second kind of resource on a server that exists. | A new identity provider for eight goblins and Warmly, and a way to map a Gumroad identity to an Adepthood account, which nothing stores. | A link flow, a callback route, token storage on Habit Goblin's volume, and refresh handling. |
| Sign-ins | One. | One, but not the one Adepthood uses. | Two (Clerk, then Adepthood once). |
| Stored secrets outside Adepthood | None. | None. | One long-lived token per linked person. |
| If Adepthood drops Gumroad | Nothing changes. Gumroad is not in the path. | The sign-in breaks. | Nothing changes. |

Gumroad is not a workable sign-in for this. A buyer need not have a Gumroad
account, Adepthood stores the sale and never a Gumroad user, and the licence
check proves a purchase, not a person. (Not checked against Gumroad's current
terms: its site is unreachable from the build environment.)

## Decision

### D1. Adepthood is the record for anyone who signs in with an Adepthood account

Option A. A request that arrives with an Adepthood token reads and writes
Adepthood's `Habit`, `Goal` and `GoalCompletion` rows through Adepthood's own
services. Habit Goblin stores nothing for that person. A request that arrives
with a Workshop (Clerk) token keeps using Habit Goblin's SQLite exactly as
today. The token decides, per request. There is no shared database and no sync.

This restores ADR 0014 D1 and supersedes Habit Goblin ADR 0001 for Adepthood
accounts. Option B stays the fallback: if the second address in D3 proves too
costly to route, the same Adepthood API can sit behind an MCP endpoint in this
repository.

### D2. Adepthood is the authorization server for that address

The server from #3532 gains a second kind of resource: the Habit Goblin
address, configured in `HABIT_GOBLIN_MCP_RESOURCE_URL`. With the variable unset
the server behaves as it does today. Two scopes are added, `habits:read` and
`habits:write`. A request may ask for vault scopes with a vault resource or
habit scopes with the Habit Goblin resource, never a mix.

No Gumroad sign-in is added anywhere, and the shared account app is not
changed.

### D3. A second address, not a second sign-in on the first

Habit Goblin serves the Adepthood sign-in at its own address, separate from
`/workshop/habit-goblin/mcp`. An assistant picks the first authorization server
a resource names, so one address cannot offer both without changing what every
Workshop tester sees. The proposed address is
`https://geoffe-gallinger.com/workshop/habit-goblin/adepthood/mcp`. The gateway
reads it from configuration, so a different host is a setting and not a code
change.

### D4. Adepthood checks every token itself

The gateway cannot read the token and keeps no key. It presents the token to
Adepthood on every call, the way it presents a Clerk token to the account app.
Adepthood verifies its own signature, the audience, the expiry, that the grant
still stands and that the account is active. Revoking in Settings therefore
stops the next call, with no cache to wait out.

The habit API accepts a token only when its `aud` is exactly the configured
Habit Goblin address. That API is the storage half of the same resource, so
this is one resource checking its own token, not a token passed on to a third
party. A vault token is refused there, and a habit token is refused by a vault.

### D5. A grant is per account, client and kind of address

`agent_grant` holds one row per account and client today. Claude uses one
client for every connector, so approving Habit Goblin would overwrite the
person's vault grant. The database key becomes account, client and resource.
The server keeps one grant per kind of address: one for the person's vault,
which still follows the vault when its address changes, and one for Habit
Goblin. Each has its own refresh tokens and its own Revoke.

### D6. A small agent API, scoped by the token

New routes under `/agents/habits`, each requiring the scope it needs:

| Route | Scope | Slice |
| --- | --- | --- |
| `GET /agents/habits/session` | any habit scope | tracer |
| `GET /agents/habits/today` | `habits:read` | tracer |
| `POST /agents/habits/{habit_id}/completions` | `habits:write` | tracer |
| `GET /agents/habits`, `GET /agents/habits/{habit_id}` | `habits:read` | breadth |
| `GET /agents/habits/{habit_id}/days` | `habits:read` | breadth |
| `PUT` and `DELETE /agents/habits/{habit_id}/days/{local_day}` | `habits:write` | breadth |

`session` returns the scopes the token holds, so Habit Goblin offers only the
tools the person approved.

They call the services the app calls (`services/checkin.py`), so a completion
logged by an assistant and one logged in the app are the same row with the same
streak. Every route is rate limited per account, and the owner always comes
from the token, never from a path or body. The limit that applies to every
route by address still applies too, and all Habit Goblin traffic arrives from
one address. That is fine for a pilot and is revisited before more accounts are
added (#4034).

The routes show the list the person sees: let-go and locked habits are left
out, and reading through an agent never unlocks one. A recording takes a day
and an optional amount. Adepthood picks the goal, by the rule a journal
suggestion uses.

### D7. Adepthood's habit meaning is kept; the tools change to fit it

In Adepthood mode Habit Goblin serves tools shaped for Adepthood's records. It
does not serve a tool whose meaning Adepthood cannot hold yet.

| Habit Goblin | Adepthood | In Adepthood mode |
| --- | --- | --- |
| Habit with one cadence | Habit with three tiered goals, a stage, energy cost and return, a streak, "brought along" or not | All of Adepthood's fields are returned as they are. |
| `completion` with no quantity | Amount-less check-in: the day's goal target, once per goal per day | Supported. |
| `completion` or `partial` with a quantity | A signed number of units added to the day | Supported. The unit is the habit's own. |
| `miss` | A zero-unit check-in | Supported. |
| `intentional_rest`, `skip` | Nothing | Not offered until [#4032](https://github.com/Geoffe-Ga/adepthood/issues/4032) decides them. Never recorded as a miss. |
| Event note | Nothing | Not offered. A note is private prose and is not dropped silently. |
| Event with its own id and version | One row per goal per local day | A day is addressed by habit and local date. |
| Experiment review | Nothing | Not offered until Adepthood can store one ([#4032](https://github.com/Geoffe-Ga/adepthood/issues/4032)). |
| Create, edit, pause, archive, reminders, export | The app's own flows | Not offered in the first slices. |

### D8. The day is the caller's local date, checked against the account

`habit_event_record` takes a time with a UTC offset. The local date in that
offset is the day the completion belongs to, so 11:58 PM Pacific lands on that
Pacific day. Adepthood then applies its own rules in the account's stored time
zone: a future day is refused and so is one older than the backfill window.
`habits_today` answers for the account's time zone and says which zone and date
it used.

### D9. A retry never logs twice

Every write carries the caller's `idempotency_key` to Adepthood as the
`Idempotency-Key` header. Adepthood's receipt table already makes a replay a
read and refuses a key reused for different work.

### D10. Off until switched on, and for named accounts first

Adepthood: no `HABIT_GOBLIN_MCP_RESOURCE_URL`, no feature.
`HABIT_GOBLIN_AGENT_PILOT_USER_IDS` lists the accounts that may approve the
connection, as `CREEK_MANAGED_VAULT_PILOT_USER_IDS` does for the managed vault.
Habit Goblin: no `ADEPTHOOD_ORIGIN` and `ADEPTHOOD_RESOURCE_URL`, no second
address, and the gateway answers as it does today.

### D11. Unlinking is revoking, and nothing is left behind

Settings lists the Habit Goblin connection beside the vault agents, with its own
wording and Revoke. Revoking ends refresh at once and access on the next call.
The habits stay in Adepthood because they were never anywhere else.

### D12. Logs carry outcomes, never content

Both sides log a route or tool name, an outcome, a status and a latency.
Neither logs a habit name, a number of units, a date a person chose, or any
part of a token.

## Amendments to earlier decisions

- **ADR 0014 D4** ("MCP is stdio first", inside this repository) is replaced by
  D1 and D3 here: the transport lives in Habit Goblin. D1, D2, D3, D6 and D7 of
  ADR 0014 stand.
- **The reverse adapter from #4007** (`HABIT_GOBLIN_URL`, `/habit-goblin/*`,
  the authoritative panel) contradicts D1 and stays off. Its removal is tracked
  under the epic.
- **Open issues #3983 to #3988 and #3990** describe building the Habit Goblin
  domain inside Adepthood. The epic says which parts this decision replaces.

## Consequences

- One sign-in, one habit list, and the app's own streak arithmetic.
- Adepthood's authorization server now serves two kinds of resource, so its
  grant key changes by migration.
- A tool call costs one request to Adepthood. If Adepthood is down, Adepthood
  mode is down, and Workshop mode is not.
- The consent page signs in with email and password only. An account that has
  only ever used Google or Apple must set a password first, or wait for social
  sign-in on that page (tracked under the epic).
- Habit Goblin's `gateway.py` differs from the copy the other goblins share.
- Reviews, rest days, skips and notes are not available in Adepthood mode until
  Adepthood can store them.
