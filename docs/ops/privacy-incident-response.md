> **Draft — owner ratification required.** Nothing in this document is an
> operational commitment until the owner named below accepts it. Every
> `[OPERATOR]` field is unfilled on purpose: it waits for a value only the
> owner can give. What he decided on 2026-10-14 is filled in. (#3075, #3268)

# Privacy incident response (draft)

This is the procedure for a suspected or confirmed privacy incident in the
Adepthood backend: what to switch off first, how to confirm it took effect,
how to revoke credentials, and how to decide who must be told.

It is written for the people who operate the deployment. It is **not** user
copy, and it promises users nothing. Publishing any operational privacy
commitment waits until the owner has accepted a rehearsed version of this
runbook (#3075 release gate).

## 0. Ownership

| Role | Who | How to reach them |
|---|---|---|
| Privacy owner (accountable, ratifies this runbook) | Geoff | [OPERATOR] |
| Incident lead (runs the steps below) | Geoff | [OPERATOR] |
| Notification reviewer (decides legal duties, §6) | Geoff | [OPERATOR] |
| Security mailbox (`SECURITY_CONTACT_ADDRESS`) | [OPERATOR]. The default is an unroutable `.example` address. | [OPERATOR] |

There is no staffed on-call rotation and no 24/7 coverage (§8). The owner's
response targets (2026-10-14) are one person's best effort, not a staffed
service level:

- acknowledge a report within 24 hours;
- assess it within 48 hours;
- notify the regulator by 72 hours when notice is required (§6).

They are the same for every severity below. How soon after that the deployment
must be in its safe state is not decided, so that part of each target is still
`[OPERATOR]`.

## 1. Severity matrix

| Severity | Meaning | Examples | First action | Target to safe state |
|---|---|---|---|---|
| SEV-1 | Journal content of identifiable users has reached, or is reaching, a party it must not reach | A content canary in a vendor or log sink. A leaked provider or vault credential in active use. Intimate content sent to a model | Flip the relevant suspension switch(es) in §2 now, before you investigate | Acknowledged in 24 hours, assessed in 48. Safe state: [OPERATOR] |
| SEV-2 | A control is broken, but there is no evidence that content has reached the wrong party | A guard bypassed in a release. A vendor policy change. A stuck account deletion. A shell or console session with no access-record entry ([platform-access.md](platform-access.md#5-break-glass)) | Flip the switch for the affected path, then investigate | Acknowledged in 24 hours, assessed in 48. Safe state: [OPERATOR] |
| SEV-3 | A weakness with no live exposure | A misconfigured, unused credential. A documentation overclaim | Fix it in the normal flow and record it | Acknowledged in 24 hours, assessed in 48. Safe state: [OPERATOR] |

When in doubt, treat the incident as the higher severity. Every switch only
narrows what the deployment does, so flipping one by mistake loses nothing a
user has written.

## 2. Controls

These four controls are environment variables on the backend service. Set one
in the platform's variables panel, then restart or redeploy the service. Each
switch is read at call time, so a restart is all it takes.

Setting a switch in the panel needs no shell or database console. Anything
beyond the panel during an incident (a shell, a console, a manual query, or
reading a secret) goes through the break-glass procedure in
[platform-access.md](platform-access.md#5-break-glass), with reason
`security_incident`, recorded before the session opens. In an outage the work
need not wait for the record to merge, but it must not start before the entry
exists.

| Control | What it refuses | What keeps working |
|---|---|---|
| `PRIVACY_SUSPEND_EXTERNAL_AI` | Every cloud language-model call: server-paid **and** BYOK. It refuses before any provider client is built. Resonance, essay letters, completion detection and page transcription answer `503 ai_suspended` and charge nothing. | Journal create, read and edit. Export. Account deletion. A cached essay letter. The care surface for an intimate entry. Classification on a write degrades to unclassified, and the entry is saved. |
| `PRIVACY_SUSPEND_VAULT_SEND` | Every content-bearing Creek vault request: ingest, reflection, upload, Voice Draft upsert, and the pipeline classify and link steps. | The capability probe, job polls and the wheel read. The content-free journal withdrawal and Voice Draft deletion. Teardown reconciliation. |
| `BOTMASON_DAILY_GENERATION_CEILING` set to `0` | Every *charged* generation. | BYOK generations. They are never charged, so this control does not stop them: use `PRIVACY_SUSPEND_EXTERNAL_AI` for that. |
| `CREEK_MANAGED_VAULT_ACTIVATION_ENABLED` set to `false` | **New** managed-vault activations. | Existing vaults keep replicating. Use `PRIVACY_SUSPEND_VAULT_SEND` to stop that. |

For both suspension switches, **only unset, empty or `false` is off**. Every
other value suspends, including `0`, `off`, `no` and a typo. The two switches
are independent: neither does the other's work.

**What both switches together do not stop.** Flipping both stops every call this
server makes to a language model or a vault with a writer's content in it. It
does not stop:

- **Habit text to and from Habit Goblin.** While `HABIT_GOBLIN_URL` is set, habit
  names and logs go there, never journal text. To stop that, unset
  `HABIT_GOBLIN_URL`: the habit controls it serves then answer
  `503 habit_goblin_unavailable`. Separately, while
  `WORKSHOP_ASSERTION_ISSUER_URL` is set, Habit Goblin can read and log the
  habits of each person who allowed it. Unset it to stop that for everybody at
  once; each person's choice is kept.
- **A page read already admitted** (#3187). A writer who uses their own key has a
  page read by sending it from their device straight to the vendor. The device
  first asks `POST /journal/transcribe-page/direct-admission`, and that is where
  `PRIVACY_SUSPEND_EXTERNAL_AI` stops new reads. A read admitted just before the
  switch took effect can still go out and finish, because the server cannot
  recall a call it is not part of. The device gives up on the vendor after
  60 seconds (the timeout `frontend/src/api/byokDirect.ts` aborts at), so count
  any read admitted in the minute before the safe state as possible egress. The
  routes the server relays itself (reflections, letters, completion detection)
  check the switch before every call and have no such window.
- **Someone reading a vault directly.** An agent a writer connected, or an open
  operator grant, calls the vault without passing through this server. §4 says
  how to end their tokens.

**Confirm the safe state.** Do not rely on having typed the variable:

1. The boot log of each restarted worker carries one line,
   `privacy_suspension_state active=<names>`. A value that is not a recognised
   spelling adds one `privacy_suspension_value_malformed` warning, naming the
   variable but never its value.
2. `GET /admin/privacy-suspensions` (admin only) returns
   `{"external_ai_suspended": …, "vault_send_suspended": …}` from the serving
   process. That response is the "time to safe state" probe: record the time
   it first reads `true`.
3. `GET /admin/vault-teardowns` (admin only) lists every unconfirmed managed
   vault teardown, with the time it was requested in `pending_since` (§5).

The register of every party that receives user data, and through which code
path, is `backend/src/privacy/recipients.py`. Use it to decide which control
covers a given recipient. Do not restate it here.

## 3. Claim → control → recovery evidence

The claim ids are those of the claim ledger, `docs/legal/claim-ledger.json`,
where every one of these is still withheld from publication. C25 to C29 are the
managed-vault safeguards of #3885. Each row says what stops further harm to the
claim during an incident, and what proves the claim holds again afterwards.

| Claim | Statement (short) | Control during the incident | Recovery evidence |
|---|---|---|---|
| C04 | Journal content will not train AI models | `PRIVACY_SUSPEND_EXTERNAL_AI` | Vendor terms re-verified against the register (owner). The probe reads `true` until they are. |
| C05 | Journal content will not be used to sell to users | `PRIVACY_SUSPEND_EXTERNAL_AI` and `PRIVACY_SUSPEND_VAULT_SEND` | The register shows no new recipient. Vendor terms re-verified (owner). |
| C06 | Journal content will not be sold or disclosed for others' purposes | `PRIVACY_SUSPEND_EXTERNAL_AI` and `PRIVACY_SUSPEND_VAULT_SEND` | As C05, and each processor's purpose re-attested (owner). |
| C07 | Intimate entries do not leave the primary journal boundary | `PRIVACY_SUSPEND_EXTERNAL_AI` and `PRIVACY_SUSPEND_VAULT_SEND` | The intimate-floor test suite is green on the serving build. |
| C08 | Intimate entries are not used for AI inference | `PRIVACY_SUSPEND_EXTERNAL_AI` | As C07. |
| C09 | Intimate entries are not indexed or ontologized | `PRIVACY_SUSPEND_EXTERNAL_AI` and `PRIVACY_SUSPEND_VAULT_SEND` | As C07, and no corpus fragment exists for an intimate entry. |
| C10 | Intimate entries are not context for other entries | `PRIVACY_SUSPEND_EXTERNAL_AI` | As C07. |
| C11 | Intimate entries are not replicated to Creek | `PRIVACY_SUSPEND_VAULT_SEND`; `GET /admin/vault-teardowns` | Withdrawals for the affected entries landed (§5). |
| C12 | Intimate content is absent from logs and telemetry | Unset `SENTRY_DSN`; `PRIVACY_SUSPEND_EXTERNAL_AI` | A canary test over the telemetry sinks is green (depends on #3064). |
| C13 | A vault reflects with local models in the private boundary | `PRIVACY_SUSPEND_VAULT_SEND`; `CREEK_MANAGED_VAULT_ACTIVATION_ENABLED` | The serving build's vault route is proven (depends on #2871). |
| C21 | Deleting or marking Intimate removes prior copies | `GET /admin/vault-teardowns`; withdrawals continue under `PRIVACY_SUSPEND_VAULT_SEND` | Every listed teardown is confirmed, and none is still pending (§5). |
| C24 | Policy, deployment and tests prove the promises | `GET /admin/privacy-suspensions` | The tabletop tests in §7 are green on the serving build. |
| C25 | Nobody has an everyday way in to a vault | Remove the role or token at the platform ([platform-access.md](platform-access.md#6-quarterly-review)); rotate `SECRET_KEY` to end every admin session | The platform's member and token lists match [platform-access.md](platform-access.md#3-roles) again, and the access record explains every console event. |
| C26 | The only way in is a pass, and the writer is told | Unset `OAUTH_SIGNING_KEYS`, so no operator token can be issued; `GET /admin/vault-operator-grants/monthly-counts` for how many grants opened | Every opened grant has a notice to its writer, and the break-glass drill (§7) is green on the serving build. |
| C27 | Every read of a vault is listed for its writer | Unset `OAUTH_SIGNING_KEYS`, so no agent or operator token can be issued for a new read | The writer's list is complete again, and their device's check of it passes. |
| C28 | Logs and error reports never hold what a writer wrote | Unset `SENTRY_DSN`; `PRIVACY_SUSPEND_EXTERNAL_AI` and `PRIVACY_SUSPEND_VAULT_SEND` if the text came back from one of those calls | The telemetry canary tests are green on the serving build. |
| C29 | A deleted vault's backups are deleted within a stated time | `GET /admin/vault-teardowns` | The teardown is confirmed, and Creek's snapshots are confirmed gone (owner; depends on #3997). |

## 4. Credential revocation

Flip the matching switch **first**, so that nothing is sent while a credential
is being replaced. Then:

- **The server's own provider key (`LLM_API_KEY`) is read by nothing** (#3067).
  No request is sent with it, so swapping it contains nothing. If one is still
  set, the boot log says `llm_api_key_unused`: unset it, and revoke the key in
  the provider's console. Rehearsed by `test_tabletop::test_compromised_llm_key`.
- **Writers' own provider keys.** A key belongs to its writer, and only they can
  revoke it, at their provider. Most of the time it reaches the server only with
  a request. But the server also **stores a copy** for some writers, in
  `vaultclassificationkey`, so that their vault can sort writing in the
  background. It is encrypted with the journal key, so whoever has the database
  and that key has these keys too. `PRIVACY_SUSPEND_VAULT_SEND` stops any key,
  stored or just sent, from going on to a vault. `PRIVACY_SUSPEND_EXTERNAL_AI`
  stops the server from calling a provider with one. If keys may have leaked,
  tell each affected writer to revoke theirs at the provider. Removing or
  replacing it on their device deletes the stored copy. A new copy is only as
  safe as the journal key, so finish that recovery first.
- **All sessions (`SECRET_KEY`).** Rotating it ends every signed-in session
  at once, and everyone has to sign in again. Generate the new value as
  `DEPLOYMENT.md` describes, set it, then restart.
- **One user's sessions.** Setting that user's `password_changed_at` to the
  current time rejects every token issued before it. A password reset does the
  same. Rehearsed by
  `test_tabletop::test_compromised_session_revoked_by_password_changed_at`.
  The person can also do it without you: Settings > Session > Sign out
  everywhere. It leaves the password, a linked Workshop account and connected
  vault agents as they are, so if one of those is what leaked, change or remove
  it as well.
- **Creek bearers.** The provisioning bearer and the handoff bearer are
  mounted files (`CREEK_PROVISIONING_AUTH_FILE`,
  `CREEK_PROVISIONING_HANDOFF_AUTH_FILE`), never environment values. Rotate
  each at Creek, replace the mounted file, and restart. Replacing the file is
  an SSH session into the service, so it is break-glass
  ([platform-access.md](platform-access.md#5-break-glass)), reason
  `security_incident`. The deployment-wide vault's bearer
  (`CREEK_VAULT_API_KEY`) is a variable instead: with
  `PRIVACY_SUSPEND_VAULT_SEND` on, replace it at that vault, set the new value,
  restart, then unset the switch. It has not been rehearsed.
- **Writers' vault credentials.** The key to each writer's own vault is stored in
  `uservaultconfig`, encrypted with the journal key, and falls with it. Turn
  `PRIVACY_SUSPEND_VAULT_SEND` on. A writer who runs their own vault has to change
  its key there and connect it again. Nothing here replaces a managed vault's
  credential: escalate that to Creek.
- **Agent and operator-grant tokens (`OAUTH_SIGNING_KEYS`).** Whoever holds a
  signing key can mint a token a vault accepts. After a leak, do not follow the
  90-day rotation in `DEPLOYMENT.md`, which keeps the old key published while
  its tokens run out. Set the new key **alone** and restart: vaults drop the old
  key within the 5 minutes they cache the key set, and every token it signed
  stops with it. An agent then has to refresh its token, or be approved again.
  While the variable is unset, no token is issued at all.
- **Habit Goblin (`HABIT_GOBLIN_TOKEN_SECRET`).** It signs the tokens this
  server uses to act for an account at Habit Goblin, so its holder can act for
  any of them. Unset `HABIT_GOBLIN_URL`, set the same new secret on both
  services, then set the address again.
- **Gumroad (`GUMROAD_WEBHOOK_SECRET`, `GUMROAD_API_TOKEN`).** Neither reaches
  journal content. The webhook secret lets its holder forge a purchase or a
  refund: rotate it as "Gumroad Webhook Registration" in `DEPLOYMENT.md` says.
  The API token checks licences at signup: revoke it in Gumroad and set a new
  one. Signups that need a licence are refused until you do.
- **Mail (`RESEND_API_KEY`, or `SMTP_PASSWORD`).** Its holder can send mail as this
  deployment, a false password reset included. Revoke it at the mail provider and
  set a new one. Password resets and operator-access emails do not go out until
  you do.
- **Journal encryption key (`JOURNAL_ENCRYPTION_KEYS`). ESCALATION, owner
  only.** A leaked key decrypts every value still written under it: the journal,
  everything derived from it, and the writers' credentials above. Prepending a
  new key alone changes nothing already stored. Moving the stored values is a
  separate step, the re-encryption sweep
  (`python -m scripts.journal_encryption_sweep`), run as "Rotation" in
  [Journal Encryption at Rest](../../DEPLOYMENT.md#journal-encryption-at-rest)
  describes: audit, dry run, `reencrypt --apply`, then audit again until it exits
  `0`. It needs no console. Only after that can the old key come off the list.
  The sweep cannot help a copy of the database taken earlier, or a backup made
  before it: the leaked key still opens both. Retiring the old key is a custody
  decision that cannot be undone once the key is destroyed, and the backups made
  under it need it. Do not improvise it.

## 5. Withdrawal and teardown reconciliation

Vault withdrawals and deletions are content-free, so they keep running under
`PRIVACY_SUSPEND_VAULT_SEND`. That is deliberate: an incident is when a stuck
deletion most needs to land.

1. `GET /admin/vault-teardowns` lists each unconfirmed teardown with its
   `state`, `attempts`, `retryable`, `failure_reason` and `pending_since`.
   `pending_since` is when the teardown was **requested**, not when it was
   last retried, so a stuck deletion keeps its true age across retries.
2. A teardown that stays pending past [OPERATOR] is a SEV-2. Escalate it to
   Creek with its `creek_job_id`. Never send journal content.
3. Entries written while `PRIVACY_SUSPEND_VAULT_SEND` was on **are sent when it
   is unset**, with nobody pressing anything (#3881): the recovery loop sends
   each account's owed entries to its vault, a few at a time. Only accounts whose
   standing consent covers the journal are sent, and never an Intimate entry. So
   leave the switch on until the vault may have that writing. A refused send is
   recorded as suspended, not degraded (#3107): it owes no withdrawal and adds
   no teardown or obligation here. An entry that already had a vault copy keeps
   owing that copy's withdrawal.

Rehearsed by `test_tabletop::test_stuck_deletion_visible_and_withdraw_continues`.

## 6. Notification decision

Whether, when and whom to notify (regulators, affected users) is a **legal
determination**. The notification reviewer named in §0 makes it, not the
incident lead. The incident lead's job is to hand the reviewer:

- the time of detection, and the time the probe first read the safe state;
- which controls were flipped, and when;
- which recipients from `backend/src/privacy/recipients.py` were involved;
- the affected account count, as a number. No account list goes into a
  ticket.

Timing: when the reviewer decides that notice to a regulator is required, it is
given by 72 hours from awareness of the incident (owner, 2026-10-14).

Jurisdiction and wording: [OPERATOR].

## 7. Tabletop scenarios

Each scenario is an automated test in
`backend/tests/incident/test_tabletop.py`. For each step, the test records what
the system was observed to do (a status code, the requests that reached a fake
provider or vault, a listed row). It then asserts the whole sequence: unsafe
before the operator acts, safe after. A live rehearsal on the real deployment
is the owner's (#3075).

| Scenario | Safe state reached by | Test |
|---|---|---|
| (a) A content canary is found at an external provider | `PRIVACY_SUSPEND_EXTERNAL_AI` | `test_tabletop::test_canary_leak_contained_by_ai_switch` |
| (b) A compromised server provider key | Nothing to contain: no request carries `LLM_API_KEY`. Unset it and revoke it (§4) | `test_tabletop::test_compromised_llm_key` |
| (c) A compromised user session | `password_changed_at` | `test_tabletop::test_compromised_session_revoked_by_password_changed_at` |
| (d) The AI budget is exhausted | `BOTMASON_DAILY_GENERATION_CEILING` set to `0`, plus `PRIVACY_SUSPEND_EXTERNAL_AI` for BYOK | `test_tabletop::test_budget_exhaustion_ceiling_zero_then_switch_for_byok` |
| (e) False model readiness at the vault | `PRIVACY_SUSPEND_VAULT_SEND` | `test_tabletop::test_false_model_readiness_contained_by_vault_send_switch` |
| (f) A stuck deletion | `GET /admin/vault-teardowns`; withdrawals continue | `test_tabletop::test_stuck_deletion_visible_and_withdraw_continues` |
| (g) A vendor changes its data policy | `PRIVACY_SUSPEND_EXTERNAL_AI` | `test_tabletop::test_vendor_policy_change` |
| (h) A restored backup brings back what people deleted | `RESTORE_SUPPRESSION_REQUIRED` and `RESTORE_ID` refuse to serve; the reapply in [step 7 of the restore procedure](../../DEPLOYMENT.md#backups-and-restore) deletes it again | `test_tabletop::test_restore_incident_boot_refused_until_deletions_are_reapplied` |
| (i) Break-glass: an incident needs a look inside one writer's vault | A `security_incident` operator grant ([RECOVERY-RUNBOOK.md](../../RECOVERY-RUNBOOK.md#reading-a-writers-vault)). It opens at once, the writer is told at once, and it ends at their "Stop now" or its end time | `test_tabletop::test_break_glass_grant_tells_the_writer_and_ends_when_they_stop_it` |

## 8. Non-goals

- There is **no** 24/7 coverage, **no** on-call rotation and **no** paging.
  Nothing here should be read as promising any of them.
- Journal content never goes into a ticket, a chat, an email or a log while
  you handle an incident. Refer to entries and accounts by id only.
- This runbook makes no legal-compliance claim.

## 9. Known side effects of the switches

- `PRIVACY_SUSPEND_VAULT_SEND` also refuses the pipeline's classify and link
  steps. The stage ends on the first attempt the switch refuses, with the log
  line `creek vault pipeline stage suspended by operator`, and is not retried
  further. That holds for a fresh stage, for a retry of a stage already in
  flight when the switch was set, and for a stage resumed at startup. A
  refusal proves only that *its own* attempt never left the process, so the
  run's outcome depends on its earlier attempts. It is recorded `failed` when
  no attempt could have reached the vault: a fresh stage, or one whose earlier
  job definitively failed. It is recorded `ambiguous` when an earlier attempt
  went out and was never answered, so it may have landed; count it as possible
  egress. Nothing re-runs the stage when the
  switch is unset: it runs again only when a later trigger (a new journal
  write, for example) starts a new pipeline run. That is expected, not a
  second incident.
- Entries written under the vault-send suspension are sent to their vault
  automatically once the switch is unset (§5).
- Under `PRIVACY_SUSPEND_EXTERNAL_AI`, a corpus consent grant is recorded,
  but its backfill sweep stops before the first entry and leaves every entry
  unmarked. Entries written during the suspension are saved, but not
  classified into the corpus. **Neither resumes on its own when the switch is
  unset.** There is no automatic resume, by the owner's decision (2026-10-14),
  and no operator tool to start a sweep. The people affected can grant consent
  again, which re-runs the backfill over the history that waited.
- `PRIVACY_SUSPEND_EXTERNAL_AI` refuses the resonance route before it decides
  where the reflection comes from, so for the duration a vault-bound writer
  also gets `ai_suspended` rather than a vault reflection.
