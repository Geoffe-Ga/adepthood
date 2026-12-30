# ADR 0011: A managed vault holds a whole digital life, reads it at any time, and is operator-readable under access safeguards

- **Status:** Accepted (owner decisions, 2026-11-30)
- **Date:** 2026-11-30
- **Decider:** Geoff (owner). He answered a decision sheet on 2026-11-30 and
  two follow-up questions the same night: the 50,000-fragment envelope
  (decision 1) and what is done about operator access (decision 5a). The
  answers are recorded in
  [#3877](https://github.com/Geoffe-Ga/adepthood/issues/3877) and in the
  "Owner decisions (2026-11-30)" tables of epics
  [#3863](https://github.com/Geoffe-Ga/adepthood/issues/3863) and
  [Creek-Vault#2188](https://github.com/Geoffe-Ga/Creek-Vault/issues/2188).
  An agent wrote this record down; it decided nothing. Wherever this record
  and the owner's answers disagree, the owner's answers govern.
- **Issue:** [#3877](https://github.com/Geoffe-Ga/adepthood/issues/3877)
- **Epics:** [#3863](https://github.com/Geoffe-Ga/adepthood/issues/3863)
  (the vault seam), [#3885](https://github.com/Geoffe-Ga/adepthood/issues/3885)
  (operator access to a managed vault)
- **Amends, by appended dated sections:**
  [ADR 0009](0009-privacy-custody-and-inference-architecture.md) (decisions 5
  and 5a) and [ADR 0007](0007-demand-provisioned-confidential-vaults.md)
  (decisions 3 and 4, and the word "confidential" in its file name). Neither
  record's original text is rewritten.
- **Paired record:**
  [Creek-Vault ADR-0019](https://github.com/Geoffe-Ga/Creek-Vault/blob/main/creek-tools/docs/architecture/ADR/0019-managed-vault-use-case-and-capacity-envelope.md)
  ([Creek-Vault#2209](https://github.com/Geoffe-Ga/Creek-Vault/issues/2209)),
  which records the same decisions on the vault side and amends
  [Creek-Vault ADR-0014](https://github.com/Geoffe-Ga/Creek-Vault/blob/main/creek-tools/docs/architecture/ADR/0014-provider-managed-custody-for-ordinary-fly.md).
- **Release gate:** B24
  ([#3076](https://github.com/Geoffe-Ga/adepthood/issues/3076)). This record
  makes no public claim and changes no code.

## Context

Before 2026-11-30 no document fixed how large a Corpus is, how long an
import may take, how many vaults to design for, or what a managed vault is
once the keys decided in ADR 0009 are held by the user. NORTH-STAR does not mention seeding at all
([#2255](https://github.com/Geoffe-Ga/adepthood/issues/2255)).

The records that did speak pulled in different directions:

- [ADR 0009](0009-privacy-custody-and-inference-architecture.md) Decision item
  1 decided the premise that the operator cannot read people's journal
  entries, and its 2026-10-07 amendment on
  [ADR 0007](0007-demand-provisioned-confidential-vaults.md) Decision 4 says
  provider-managed custody "is decided to stop being an acceptable resting
  place for journal content", with ciphertext under the person's key as the
  target.
- A managed vault runs its pipeline unattended (classify, link, reflect), and
  the cross-layer analysis of 2026-11-30 (epics #3863 and
  Creek-Vault#2188) found that a whole-life import makes those passes run for
  hours. A vault that holds only ciphertext cannot run them while the person
  is away.
- ADR 0007 Decision 3 fixed the reference Machine (`shared-cpu-1x`, 1 GB RAM)
  as a replaceable implementation choice, and Decision 7 set review triggers
  at 500 activated vaults and 1,000 provisioned volumes, without a design
  target below them.

The owner answered these on 2026-11-30.

## Decision

The owner's answers, numbered as on the decision sheet. Each item names the
issues that implement it.

1. **What a Corpus holds: a whole digital life.** Full ChatGPT, Claude and
   Discord histories, Obsidian vaults and Drive folders. **The design
   envelope is 50,000 fragments per managed vault** (confirmed in the
   follow-up). Seeding a whole digital life, up to that envelope, is in
   scope; NORTH-STAR is not edited here, and its silence on seeding stays
   tracked by [#2255](https://github.com/Geoffe-Ga/adepthood/issues/2255).
   The vault-side measurement of the envelope is
   [Creek-Vault#2205](https://github.com/Geoffe-Ga/Creek-Vault/issues/2205),
   as Creek-Vault ADR-0019 records. Implemented by
   [#3882](https://github.com/Geoffe-Ga/adepthood/issues/3882) (virtualise the
   Seed run list) and
   [#3883](https://github.com/Geoffe-Ga/adepthood/issues/3883) (truthful
   dashboard counts); the upload path for a large folder is still open
   (#3884, below).
2. **Time to usable after an import: by tomorrow.** The import is handed off;
   the app says when it is done. Implemented by
   [#3810](https://github.com/Geoffe-Ga/adepthood/issues/3810) (the server
   finishes an upload run it stops hearing from) and
   [#3878](https://github.com/Geoffe-Ga/adepthood/issues/3878) (say it will be
   ready by tomorrow, let the writer leave, and leave a notice when it is
   done; after #3810 and
   [#3867](https://github.com/Geoffe-Ga/adepthood/issues/3867)). On the vault
   side, by
   [Creek-Vault#2203](https://github.com/Geoffe-Ga/Creek-Vault/issues/2203)
   (an interrupted job resumes at the next start).
3. **Who needs a vault: an opt-in depth.** The floor reflects without a
   vault; the vault adds imports, linking and agent access. This restates
   ADR 0007 Decision 1 and the Day-1 floor of
   [ADR 0005](0005-operator-side-ontologization.md): the journal floor never
   depends on a vault. Epic #3863 reads it as "Postgres stays the journal's
   system of record". Implemented by
   [#3881](https://github.com/Geoffe-Ga/adepthood/issues/3881) (an entry whose
   vault copy is missing or stale is marked and re-sent). What the floor
   reflects with no vault is open (#3880, below).

   *Note, 2026-12-23 ([#4002](https://github.com/Geoffe-Ga/adepthood/issues/4002)):*
   the owner answered #3880 on 2026-12-22, and it is closed. **There is no
   reflection without AI:** a writer with no vault and no key of their own
   is asked for an AI key (#4001), and nothing word-matched or rule-based
   stands in for one. **Entries are sorted only in a Corpus:** Adepthood's
   own server sends no entry to a model to be sorted, so the floor without
   a vault keeps and shows the writer's journal but sorts nothing. The
   privacy policy and the consent copy say so as of #4002.
4. **Fleet to design for: about 100 activated vaults.** This is a design
   target, not a cap. ADR 0007 Decision 7's review triggers stay. The pilot
   allowlist already accepts 1 to 100 account ids
   (`docs/managed-vault-pilot.md:15-16`, `:128`).
   [Creek-Vault ADR-0017](https://github.com/Geoffe-Ga/Creek-Vault/blob/main/creek-tools/docs/architecture/ADR/0017-release-pilot-budget-15-allocations-usd-60.md)'s
   release cap of 15 live allocations is unchanged until the owner raises it.
   Implemented on the vault side by
   [Creek-Vault#2207](https://github.com/Geoffe-Ga/Creek-Vault/issues/2207).
5. **Where the reading happens once the decided user-held keys arrive: in
   the vault, any time.** The vault keeps a working plaintext copy (or its own key), so
   background passes run unattended. An activated managed vault therefore
   holds content its operator can read. ADR 0009 carries the dated amendment
   that records this as an explicit exception to its Decision item 1; that
   item still governs Adepthood's own stores.
5a. **What is done about operator access: mitigate as far as possible.** The
   owner named:
    - a tamper-evident access log, off the vault and visible to the owner;
    - the owner notified of any operator or break-glass access;
    - no standing shell or database access, and break-glass only with a
      recorded reason;
    - no plaintext in logs, traces or error reports;
    - per-vault keys for data at rest;
    - least-privilege roles.

   Public docs and ADRs are to say exactly this. Epic
   [#3885](https://github.com/Geoffe-Ga/adepthood/issues/3885) carries the
   work; ADR 0009's amendment lists it by sub-issue, split into "now" and
   "later" as the epic does.
6. **What the vault is, physically: files plus a real index.** Creek-side:
   the folder stays the truth and a rebuildable sidecar index serves reads
   and passes
   ([Creek-Vault#2199](https://github.com/Geoffe-Ga/Creek-Vault/issues/2199),
   [#2200](https://github.com/Geoffe-Ga/Creek-Vault/issues/2200),
   [#2201](https://github.com/Geoffe-Ga/Creek-Vault/issues/2201)). Reads
   through the seam get cheaper; nothing in Adepthood's contract changes
   here.
7. **Where heavy passes run: stay small, go incremental.** Keep
   `shared-cpu-1x` and 1 GB. ADR 0007 Decision 3's reference Machine stays as
   written; passes stay long and paced, and the seam must be patient rather
   than fast. Implemented on the vault side by the memory and pacing work of
   Creek-Vault#2188 (#2189 to #2193, #2201, #2202) and on this side by the
   seam fixes of epic #3863 (#3864 to #3868, #3870, #3871).

**The rule public copy follows.** Operators can technically read a managed
vault, and each safeguard is named publicly only once it ships. Writing that
copy is [#3890](https://github.com/Geoffe-Ga/adepthood/issues/3890)'s job,
through the claim ledger (B01,
[#3057](https://github.com/Geoffe-Ga/adepthood/issues/3057)); this record
only records the rule.

**INTIMATE is unchanged.** A managed vault does not receive INTIMATE content
(ADR 0007 Decision 6; Creek-Vault ADR-0014, "INTIMATE remains local").

## Open and deferred

These are not decided by this record. Each is still open where it is filed.

- **What reflects for a writer with no vault**
  ([#3880](https://github.com/Geoffe-Ga/adepthood/issues/3880),
  `needs-spec`). Since ADR 0009 phase (a), an account with no vault and no
  key gets no classification: frequency classification and corpus backfill
  "degrade to unclassified with no cloud call" (`DEPLOYMENT.md:1015`).
  Decision 3 says the floor reflects without a vault; how it does so is open.
- **Uploading a 10,000-file folder**
  ([#3884](https://github.com/Geoffe-Ga/adepthood/issues/3884), `needs-spec`:
  pack a folder into archive parts).
- **A picked file's vault identity**
  ([#3869](https://github.com/Geoffe-Ga/adepthood/issues/3869),
  `needs-spec`).
- **Least privilege for the Adepthood platform**
  ([#3888](https://github.com/Geoffe-Ga/adepthood/issues/3888),
  `needs-spec`), and on the vault side no standing Fly access
  ([Creek-Vault#2214](https://github.com/Geoffe-Ga/Creek-Vault/issues/2214)),
  snapshot retention
  ([Creek-Vault#2215](https://github.com/Geoffe-Ga/Creek-Vault/issues/2215))
  and per-vault keys under an external key service
  ([Creek-Vault#2216](https://github.com/Geoffe-Ga/Creek-Vault/issues/2216)),
  each `needs-spec`.
- **Vault-side decisions still to take**: embedding a fragment's body
  ([Creek-Vault#2206](https://github.com/Geoffe-Ga/Creek-Vault/issues/2206))
  and a rolling converge on a vault-image release
  ([Creek-Vault#2208](https://github.com/Geoffe-Ga/Creek-Vault/issues/2208)).
- **ADR 0009's own open owner questions** (D03, MIGRATION-RETIREMENT,
  D02-PRIMITIVES, BYOK-CONSENT, INTIMATE-DEVICE, BUDGET, REVIEWERS) are not
  touched.
- **Phase (d)**
  ([#3583](https://github.com/Geoffe-Ga/adepthood/issues/3583), `needs-spec`)
  is re-read against decision 5 in ADR 0009's amendment; its spec is still
  open.

## Consequences

- Seed runs of thousands of files are the designed case, and an import of a
  whole digital life is handed off rather than watched. A pass outlives any
  web process: see "Amendment 2026-12-11" below.
- The 50,000-fragment envelope is the figure capacity work is judged
  against, on both sides of the seam.
- No worker-tier redesign is made for scale; the work is to fix what about a
  hundred long passes would break. The pilot allowlist bound and ADR 0007
  Decision 7's review triggers need no change.
- An activated managed vault keeps working plaintext. The phrase "The
  operator cannot read your journal" is a statement ADR 0009 Decision item 1 makes about
  Adepthood's own stores; it is not true at rest in an activated managed
  vault, and no record or copy may say otherwise.
- The exception is accepted only together with the safeguards of epic #3885.
  Until each ships, the access it closes is open, and the epic's honest
  limits stand: a person with control of the platform account can still, in
  principle, read a running vault.
- ADR 0007's file name keeps the word "confidential" for link stability; its
  amendment records that the word is historical.
- Nothing here is a public claim. Each claim waits for B24
  ([#3076](https://github.com/Geoffe-Ga/adepthood/issues/3076)).

## Amendment 2026-12-11: a pass outlives a web process

When this record was accepted, advancing a pass from durable state on a tick
([#3879](https://github.com/Geoffe-Ga/adepthood/issues/3879)) was listed as
open. It has since shipped, so it is no longer open, and this note records
how a pass outlives the web process that started it.

- **A pass is rows, not a coroutine.** Each rung of a pass is a
  `vaultpipelinerun` row. What the pass does next, and when, is written on
  that row as `next_check_at`. A request that starts a pass sends its first
  rung and returns
  ([#3994](https://github.com/Geoffe-Ga/adepthood/issues/3994)); it never
  waits in-process for the vault.
- **Every worker ticks.** Each web worker runs a tick every few seconds. The
  tick claims rows that are due under a short lease, takes one bounded step
  on each, and writes the next `next_check_at`. A deploy, crash or
  scale-down drops at most the step in flight. That step's lease goes stale
  and any surviving or later worker picks up the row where it stood.
- **One table decides every wait.** How long a pass waits between steps is
  decided in one place, `backend/src/domain/vault_pass_waits.py`
  ([#3996](https://github.com/Geoffe-Ga/adepthood/issues/3996)). It maps
  each (ladder stage, condition) pair to a delay schedule and a bound. The
  conditions are:
  - a job still going;
  - the vault reporting another pass holding its lock;
  - a transient refusal;
  - a lost job;
  - a vault that did not answer;
  - a client that could not be resolved.

  A job is checked at most a keep-awake interval apart, far inside Fly's idle
  stop, so a long pass keeps its vault awake without a request open.

Nothing in the Decision above changes.
