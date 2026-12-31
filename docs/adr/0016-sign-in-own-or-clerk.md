# ADR 0016: Keep Adepthood's own sign-in, or move it to Clerk

- **Status:** Accepted (by the owner, 2026-12-21)
- **Date:** 2026-12-18
- **Issue:** [#4052](https://github.com/Geoffe-Ga/adepthood/issues/4052) (epic)
- **Related:** the Habit Goblin decision record proposed in pull request
  [#4035](https://github.com/Geoffe-Ga/adepthood/pull/4035), not yet merged
  (its option C, "shared identity first", is the question reopened here),
  [ADR 0009](0009-privacy-custody-and-inference-architecture.md), the account
  app's
  [production runbook](https://github.com/Geoffe-Ga/creekmasons-auth/blob/main/docs/runbooks/pilot-production.md),
  and Habit Goblin pull request
  [#44](https://github.com/rubotpaul-assistant/habit-goblin/pull/44)

## Context

The owner asked whether Adepthood's sign-in should move to Clerk, the service
the Workshop account app (`auth.geoffe-gallinger.com`), the goblins and Warmly
already use, and said he regrets having built his own.

"Sign-in" is three separate things in this codebase. They have different
answers, so this record keeps them apart.

1. **Proving who a person is.** Passwords, password reset, lockout, Google,
   Apple, and the session token the app carries.
2. **The account itself.** The `user` row and everything keyed to its integer
   id: habits, journal, licence, vault, entitlements, admin role.
3. **Letting an agent act for a person.** The OAuth server that vault agents
   use, and that pull request #4035 extends to Habit Goblin.

### What Adepthood has today

| Part | Where | Size and state |
| --- | --- | --- |
| Password sign-up, login, refresh, reset, lockout, re-authentication | `backend/src/routers/auth.py` | 2,397 lines. bcrypt, 12 rounds, no pepper and no pre-hash (`_hash_password`). Minimum length 8. Thirteen numbered `BUG-AUTH` fixes are recorded in the source. |
| Session token | same file | One HS256 token signed with the app's own secret, 30 days, refreshed by `POST /auth/refresh`, revocable (`models/revoked_token.py`). |
| Google and Apple | `services/oauth_google.py`, `services/oauth_apple.py`, `services/oidc.py`, `models/auth_identity.py` | Each provider account is a row keyed on the provider's subject. A social-only account holds a random password nobody knows (`auth.py`, the social sign-up path). |
| The app's side | `frontend/src/context/AuthContext.tsx` (1,014 lines), `frontend/src/features/Auth/` (about 2,500 lines) | Expo with `expo-auth-session`, `expo-apple-authentication`, `expo-secure-store`. |
| Who reads the signed-in user | `dependencies/auth.py`, `routers/auth.py::get_current_user` | 44 backend modules depend on it. They need a user id and nothing else. |
| Tests that sign in | `backend/tests/test_auth.py` and the reset suites; the end-to-end lane; the authorization matrix | About 70 of the 209 end-to-end files call the real login or sign-up route. The matrix mints its identities through `/auth/login`. |
| Licence | `models/license_binding.py`, `integrations/gumroad.py` | A Gumroad sale is bound to one `user.id` at sign-up. |
| Agent OAuth server | `routers/oauth.py`, `routers/oauth_tokens.py`, `services/oauth_*.py`, `models/agent_grant.py` | About 3,400 lines. Each account's own vault address is the audience. The consent page signs in with email and password only (#4031). |

### What the Workshop's Clerk has today

Read from the production instance's configuration on 2026-12-18 and from the
account app's code. Nothing here was changed.

- One Clerk application, "The Creekmasons", with a Development and a
  Production instance. Every Workshop product shares its users.
- Sign-in is email with a password or an emailed code. **Google and Apple are
  switched off and hold no credentials.**
- Passwords must be at least **15** characters, and a password found in a
  breach list is refused at sign-in.
- A session lasts at most **7 days**. Session tokens live 60 seconds and are
  renewed by Clerk's SDK.
- Sign-up is open to anyone. Clerk's branding is shown.
- For the goblins, Clerk is already an OAuth server with custom scopes (fifteen
  of them, made by hand in the Dashboard), a fixed audience per goblin address,
  and clients registered by metadata document. Its access tokens are opaque and
  are checked by asking Clerk on every call
  (`creekmasons-auth/app/api/internal/pilot/[product]/authorize/route.ts`).

### What phase 0 confirmed

Tested on 2026-12-22 against the Workshop's Clerk **Development** instance
(#4053), with four made-up accounts that were deleted afterwards. Accounts were
created through Clerk's Backend API and signed in through its Frontend API.
Development and Production were read on the same day and have the same password
rules, device-trust setting and session length, so the results should carry
over; they were not repeated on Production.

| Question | Result |
| --- | --- |
| Does a bcrypt hash at 12 rounds import as a password? | Yes. Three imported hashes verified, and the account with a long password signed in. |
| Does an imported 8-character password work under the 15-character rule? | It signs in. The rule applies only when a password is set: a change or a reset to fewer than 15 characters is refused. |
| Does the breach check stop an imported password? | Yes, at sign-in. An account whose password is in a known breach is refused and told to reset. The reset worked and required 15 characters. |
| What is asked at first sign-in on a device? | A code sent by email, after the password, because device trust is on. Every imported account met this once. |
| What can an account imported with no password do? | Password sign-in is refused. It can sign in with a code sent by email. |
| Is the external id kept? | Yes. It can be searched exactly, and a second user with the same id is refused. It is not in the session token. |
| Can an email be imported as unverified? | An added address, yes. A user's first address was marked verified when the user was created; creating that one unverified was not tried. |
| What does a native session token carry? | RS256, a key id, `iss` equal to the instance, `sub` equal to the Clerk user id, `sid`, `exp`, `nbf`, `iat`, and a 60-second life. **No `azp` (permitted origin).** A browser token for the same account carries `azp`. |
| How long does a session last? | 7 days, as configured, on both instances. |

"Native" here means a session requested the way a native client requests one,
with no browser cookie and no origin. It was not run through Clerk's Expo SDK
on a device.

### What is still unchecked

Clerk's documentation and pricing pages are not reachable from the build
environment. These remain stated from general knowledge and **must be confirmed
before any phase that depends on them**:

- that a Google or Apple account is joined to an imported user by its verified
  email on first sign-in. It needs a real Google or Apple login, so it is
  checked when the owner sets those up (#4059);
- that Clerk's Expo SDK signs in natively with Apple and Google and runs on
  Expo web (#4062);
- how fast accounts may be imported. Four create calls returned no rate-limit
  headers (#4060);
- what Clerk costs at Adepthood's size, and whether a session longer than 7
  days or removing the branding needs a paid plan (#4054);
- how many Adepthood accounts exist, and how many are social-only (#4054).

## Options

| | A. Keep it all | B. Move everything | C. Clerk proves who you are; Adepthood keeps the rest | D. Link only |
| --- | --- | --- | --- | --- |
| What it is | No change. | Clerk signs people in **and** replaces the agent OAuth server. | Clerk replaces part 1. The `user` row and the agent OAuth server stay. | An Adepthood account can be linked to a Workshop account. Both sign-ins remain. |
| Code that goes | None. | Parts 1 and 3: about 6,400 backend lines, the app's auth screens. | Part 1: about 3,000 backend lines, three tables, most of `features/Auth/`. | None. |
| Code that arrives | None. | Clerk SDK in the app, a token check, a licence step, an import, and a Clerk-shaped rebuild of per-vault agent grants in Adepthood **and** Creek. | Clerk SDK in the app, a token check, a licence step, an import, a test sign-in seam. | One provider in `auth_identity`, one link screen. |
| One account across the Workshop | No. | Yes. | Yes. | Yes, for people who link. |
| Risk to people signing in | None. | High. Every sign-in and every agent connection changes at once. | Medium. Every sign-in changes; agents are untouched. | Low. Additive. |
| What the owner still maintains | All three parts. | The account, plus whatever replaces per-vault grants. | The account and the agent OAuth server. | All three parts, plus the link. |
| Reversible | n/a | Hard after the old tables go. | Yes until the last phase, if both sign-ins run side by side first. | Yes. |
| Effort | None. | Largest. Several weeks and two repositories. | Large. Several weeks, one repository, in phases. | Small. Days. |

## The questions asked, one at a time

### Existing users and their passwords

Adepthood's hashes are plain bcrypt at 12 rounds with nothing added, which is
the form Clerk imports (confirmed in phase 0, above). The
import would create each Clerk user with Adepthood's `user.id` as its external
id, its email marked verified only where `user.email_verified` is true, and its
hash where the account has a real password.

Three things make this less clean than it sounds:

- **Social-only accounts must be imported with no password.** Their stored hash
  is of a random string. Importing it would give them a password nobody knows.
- **The password rules differ.** Adepthood allows 8 characters; the Workshop
  requires 15 and refuses breached passwords at sign-in. Phase 0 found that an
  imported short password keeps working until the person next changes it, and
  that only a breached password is refused at first sign-in. So nobody has to
  reset because of length alone, and the Workshop's rule need not be relaxed.
  How many people hold a breached password cannot be known before they try.
- **Nobody can be moved silently.** A person's first sign-in after the switch
  goes through Clerk's screens, and on each new device it asks for a code sent
  by email after the password. Anyone the import missed, and anyone refused for
  a breached password, needs a working "reset your password" path on day one.

### Google and Apple

Both would have to be set up on Clerk Production first, where they are off
today. To keep each person attached to their existing account, Clerk must use
the **same Google project** and the **same Apple developer team** as Adepthood
does now: Apple's user id and its private relay addresses are issued per team,
and a different team would make every Apple user look new. Joining is then by
verified email at first sign-in (still unchecked, above). Until a person has
signed in with Google or Apple, an account imported with no password can sign
in only with a code sent by email. A person whose Apple account
hides their email, and whose relay address changed, would land in a new empty
account. That case needs a planned recovery path before the switch.

### The Expo app

`AuthContext.tsx` and most of `features/Auth/` are replaced by Clerk's Expo
SDK: sign-in, sign-up, reset and social buttons become Clerk's flows, and the
API client asks the SDK for a token before each request. What stays and must be
re-fitted: the re-authentication sheet before sensitive actions, the purge of
local data when a different account signs in on the same device, and offline
start. The 60-second token means the app cannot make an authenticated call
while Clerk is unreachable, where today a 30-day token keeps working.

### The FastAPI token check

Small in principle. `get_current_user` verifies a Clerk session token against
Clerk's published keys, checks the issuer, and maps Clerk's user id to the
local `user` row through `auth_identity` (a new provider value). The 44 modules
that depend on it do not change.

The account app's runbook also lists a check of the permitted origin. Phase 0
found that a native session token has no `azp` claim, so that check can apply
only to a token that carries one, which is the web build. For the app on a
phone, the signature, the issuer and the expiry are all there is to check.

The cost is in the tests. No test here may depend on the network, yet about 70
end-to-end specs and the authorization matrix sign in through `/auth/login`.
They need a local stand-in issuer that the backend trusts only in test lanes.
That seam is new security-sensitive code and has to be impossible to switch on
in production.

### The vault-agent OAuth server

**Keep it.** This is the part of "auth" that is not generic. It issues tokens
whose audience is one account's own vault, lets a person approve a subset of
what an agent asks for, shows and stops each agent in Settings, and answers
Creek's question about whether a token still stands. Clerk can act as an OAuth
server for a fixed list of addresses, as it does for the goblins, but each
address and each scope is set by hand in the Dashboard, its tokens must be
checked online, and nothing lists scopes from outside. One address per person's
vault does not fit that shape, and rebuilding it would also change Creek's
published contract.

Under option C only its sign-in step changes: the consent page accepts a Clerk
session, which also closes #4031 (a Google- or Apple-only person cannot approve
an agent today).

### The Gumroad licence

Unaffected in storage: `license_binding` is keyed to `user.id`, which stays.
What changes is the moment it is checked. Today the licence key is a field on
the sign-up form. With Clerk, sign-up happens on Clerk's screen, so the app
needs a "enter your licence" step after first sign-in, and the backend must
treat a signed-in person with no licence as not yet admitted. Because Workshop
sign-up is open to anyone, that gate becomes the only thing between a stranger
and an Adepthood account, and deserves its own tests.

### The Habit Goblin link

Pull request #4035 has two halves, and they fare differently.

- **The habit API** (`/agents/habits/*`: today's habits, record a completion,
  retry safety, the local-day rule) is needed under every option. Only the
  function that says who is calling would change.
- **The sign-in half** extends the agent OAuth server with habit permissions.
  Under A, C and D that server stays, so this half stands as built. Only under
  B is it replaced.

So the link does not have to wait for this decision unless the choice is B.

Shared identity does open a simpler shape later: the goblin address people
already use could serve Adepthood's records for a linked account, with no
second address. It is not free. Habit Goblin would then act for people on the
strength of a Clerk identity that Adepthood did not issue a token for, so
Adepthood would have to trust either Habit Goblin's word or a short assertion
from the account app, and consent and Stop would still have to be built on
Adepthood's side. That is a later, optional step, listed in the plan.

### Cost

Not confirmed (above). Three things to look up in the Clerk Dashboard before
deciding: the plan's included users and price beyond them, whether a session
longer than 7 days needs a paid plan, and whether hiding Clerk's branding does.
A journal that signs its writer out every week is a product cost, not a
billing one.

### Risks

| Risk | Applies to | What limits it |
| --- | --- | --- |
| People locked out at the switch | B, C | Run both sign-ins side by side; switch the app only after the import is checked; keep the old login until a quiet period has passed. |
| Apple users split into new accounts | B, C | Same Apple team; a tested recovery path; count the affected accounts first. |
| Sign-in depends on a second company being up | B, C | Accepted, or not: this is the main thing given up. Today only Google and Apple sign-in depend on anyone else. |
| Identity data (email, password hash, sign-in history) is held by a processor | B, C, D | Privacy notice, export and account deletion must cover it. Deleting an Adepthood account must not delete a Workshop account the person still uses for other products. |
| One user pool for every Workshop product | B, C, D | An Adepthood customer becomes a Workshop account. Open sign-up there makes the licence gate the only door. |
| A test-only sign-in seam reaches production | B, C | Fail closed at startup in production; a test that proves it. |
| The migration displaces MVP work | B, C | Phases, each shippable alone; nothing large before the MVP ships. |
| The owner keeps maintaining password, reset and social code | A, D | Accepted cost of not moving. |

## Decision

**Choose C, in phases, and do not start its large phases until the MVP has
shipped.** Clerk takes over proving who a person is. Adepthood keeps the
account and its agent OAuth server.

The owner accepted this on 2026-12-21. Acceptance is of the direction and the
order. The facts in "What is still unchecked" are confirmed before any phase
that rests on them.

The reasoning:

- The owner's regret is aimed at part 1, and part 1 is the part an identity
  service does better than a solo maintainer: passwords, reset, lockout, breach
  checks, social providers and, later, passkeys or a second factor. Thirteen
  recorded fixes say it has not been free.
- Part 3 is Adepthood's own product behaviour and has no ready replacement, so
  B costs the most and returns the least.
- A is a legitimate answer. What exists works and is tested. It loses only if
  the owner expects to keep adding sign-in features, or values one account
  across the Workshop. He has said he does.
- D alone leaves him maintaining everything he regrets, plus a link. It is
  useful as C's first phase, because it is small, additive and reversible.
- The migration is cheapest while there are few accounts. That argues for
  deciding now and scheduling it for directly after the MVP, with the checks
  in phase 0 done first.

**For the two pull requests held while this was open:** #4035 and Habit Goblin
#44 are compatible with C, so this record no longer blocks them. Each is merged
on its own merits. Merging #4035 deploys the backend, so it still waits for the
owner's yes.

## Plan

Each line is an issue of under about 700 changed lines, filed under epic #4052;
its number follows the line. Phase 0's tests were recorded here on 2026-12-22;
the owner's checks (#4054) are still open. Both sign-ins run side by side from
phase 1 to phase 5, so every phase before the last can be undone.

**Phase 0. Confirm, before committing to anything.**
1. On Clerk Development: import one real-format bcrypt account and sign in;
   test a short password against the 15-character rule; test Apple and Google
   joining by email; read a native session token's claims. Record the results
   here. (#4053, done except for Apple and Google joining, which moved to
   #4059)
2. Owner: look up cost, session length and branding on the plan; count
   Adepthood accounts and social-only accounts; decide whether Adepthood shares
   the Workshop's Clerk application or gets its own (its own loses the shared
   account). (#4054)

**Phase 1. Adepthood can recognise a Workshop account (this is option D).**
3. `auth_identity` accepts the provider `clerk`; migration and model tests.
   (#4055)
4. A verifier for Clerk session tokens (keys, issuer, and the permitted origin
   where the token carries one), off unless configured, with a local stand-in
   issuer for test lanes that cannot be enabled in production. (#4056)
5. `get_current_user` accepts either token. A signed-in person can link a
   Workshop account in Settings, and unlink it. (#4057 for the server, #4058
   for Settings)

**What phase 1 found: Adepthood's web address is outside the Workshop's.** Clerk
keeps a browser's session in a cookie for `geoffe-gallinger.com` and its
subdomains. Adepthood's web app is at `app.aptitude.guru`, so its pages never see
that session, and the account app's guide says an app at another domain cannot
join that way. Linking therefore uses Clerk's OAuth code flow with PKCE instead:
the same flow on web and phone, no new dependency in the app, and one public
OAuth application to register (`CLERK_OAUTH_CLIENT_ID` in `DEPLOYMENT.md`). This
follows Clerk's documentation and was tested against a local stand-in, not
against Clerk.

Phase 3 meets the same wall. Before #4062, choose between moving the web app
under the Workshop's domain, Clerk's satellite domains (which its documentation
lists as a paid feature), and signing in through this same OAuth flow.

**Signing in with a linked account (added 2026-12-31).** The owner asked for the
first piece of phase 3 before the MVP, for people who have already linked. The
log-in screen offers "Sign in with Workshop", which uses the OAuth flow above and
the redirect already registered for linking. It works with nobody signed in,
because the flow needs no Clerk cookie at Adepthood's address. The server trades
the code, finds the account the Clerk user is linked to, and starts Adepthood's
own session (`/auth/workshop-sign-in`).

- The link alone decides whose account opens. An address in Clerk's answer is
  never matched, and an unlinked person is told to link, not given an account:
  the import (#4060) and the licence gate (#4061) are still ahead.
- The session is Adepthood's, so #4063's work (re-authentication, the
  account-switch purge, offline start) is not needed for this and still is for
  a Clerk session in the app.
- "Sign out everywhere" in Settings (`/auth/sign-out-everywhere`) refuses every
  session made before it. It keeps the link, so this stays a way back in.
- A link is now a way in, so whoever makes one on an account holds a key to it.
  Making one takes Adepthood's own session and an account with no link yet, and
  a password reset removes it. Signing out everywhere does not.

**Phase 2. Bring the accounts over.**
6. Owner: Google and Apple on Clerk Production, with the same Google project
   and Apple team. (#4059)
7. An import script with a dry run: external id, verified email, bcrypt hash
   or none; writes each Clerk id back to `auth_identity`. Run on Development,
   then Production. (#4060)
8. The licence gate: a signed-in person with no `license_binding` reaches only
   the licence step. (#4061)

**Phase 3. The app signs in with Clerk.**
9. Clerk's Expo SDK behind a flag: sign-in, sign-up, sign-out, the token
   getter. (#4062)
10. Re-authentication, the account-switch purge and offline start on the new
    session. (#4063)
11. The end-to-end lane and the authorization matrix sign in through the
    stand-in issuer. (#4064)
12. Turn the flag on for the owner, then for everyone. (#4065)

**Phase 4. Agents.**
13. The consent page accepts a Clerk session. The agent OAuth server is
    otherwise unchanged. (#4031, filed earlier and now under this epic too)

**Phase 5. Retire, after a quiet period.**
14. Remove password login, reset, lockout and the Google and Apple routes, and
    their screens. (#4066)
15. Drop `login_attempt`, `password_reset_token` and `revoked_token`; make
    `user.password_hash` optional, then remove it. (#4067)
16. Account export and deletion cover what Clerk holds, without deleting a
    Workshop account still in use elsewhere. (#4068)

**Phase 6. Optional.**
17. Decide whether the existing Habit Goblin address should serve Adepthood's
    records for linked accounts, and retire the second address if so. (#4069)

## Consequences

- Once phase 5 is done, the owner stops maintaining password storage, reset,
  lockout and social sign-in, and has one account across the Workshop. He takes
  on a dependency on Clerk for every sign-in, a shared user pool, and a
  migration that touches every person once.
- The agent OAuth server, the licence binding, ownership checks and every
  feature keyed to `user.id` are unchanged.
- The Habit Goblin decision record in pull request #4035 stands. Its option C
  was rejected there as a way to connect one goblin; it is chosen here for a
  different reason.
- Until phase 4, #4031 as first written remains the only way to let Google and
  Apple people approve an agent.

## Open questions for the owner

Tracked on #4054.

1. Shared Clerk application, or a separate one for Adepthood? Suggested:
   shared, since one account is the point.
2. Relax the Workshop's 15-character rule, or make some Adepthood people reset?
   Suggested, now that phase 0 has shown short passwords keep working: leave
   the rule as it is. Only people with a breached password must reset.
3. Is a 7-day sign-out acceptable for a journal? Suggested: no; raise it if
   the plan allows.
4. Is depending on Clerk for every sign-in acceptable for this product?
   Suggested: yes, given it is already true of every other Workshop product.
5. Start phase 1 before the MVP ships? Suggested: phase 0 now, phase 1 only if
   it does not displace MVP work, the rest after.
