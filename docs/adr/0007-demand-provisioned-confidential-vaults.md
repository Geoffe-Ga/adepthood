# ADR 0007: Managed vaults are provisioned on demand, not at signup

- **Status:** Accepted
- **Date:** 2026-09-06
- **Issues:** [#2575](https://github.com/Geoffe-Ga/adepthood/issues/2575),
  [#2872](https://github.com/Geoffe-Ga/adepthood/issues/2872),
  [#2874](https://github.com/Geoffe-Ga/adepthood/issues/2874),
  [creek-vault#1724](https://github.com/Geoffe-Ga/Creek-Vault/issues/1724), and
  [creek-vault#1808](https://github.com/Geoffe-Ga/Creek-Vault/issues/1808)
- **Amends:** [ADR 0002](0002-intimate-content-local-routing.md) Decisions 1,
  2, and 4 and [ADR 0005](0005-operator-side-ontologization.md) Decision 4.
  It fixes the managed vault's lifecycle, cost posture, and custody truth:
  ordinary Fly custody is provider-managed; the user-held/attested design is
  future work and is not a property of the launch service.
- **Upstream counterpart:** Creek Vault
  [Creek-Vault ADR-0013](https://github.com/Geoffe-Ga/Creek-Vault/blob/main/creek-tools/docs/architecture/ADR/0013-demand-provisioned-vault-lifecycle.md)

## Context

ADR 0002 proposed one isolated Creek Vault deployment per user with user-held
keys and attested confidential compute. Ordinary Fly Machines cannot honestly
provide that custody guarantee while also restarting unattended. The launch
floor is therefore provider-managed storage for OPEN and PERSONAL material,
with INTIMATE material structurally excluded.

Issue #2575 incorrectly joined that privacy architecture to account creation.
It asked Adepthood to provision a vault during every signup even though the
North Star calls the journal a "wide, low door", and an idle per-user allocation
has a real recurring cost. Asynchrony protects signup latency; it does not
remove the storage bill or make an unsolicited managed allocation consensual.

The architectural boundary and the lifecycle question are separate. A
per-user execution boundary remains the safest fit because Creek is
single-user by design and its `/v1` contract carries no tenant identifier.
That does not imply a permanently running VM, nor a VM for an account that has
never asked for managed storage.

## Decision 1 — Signup never waits for, performs, or requires vault provisioning

Account creation succeeds using the shipped operator-side OPEN/PERSONAL corpus
floor. A provisioning outage cannot delay or roll back signup, entitlement
grant, social identity linking, or the first journal save.

Adepthood offers a managed vault as an optional, surfaced storage capability.
Provisioning begins only after the authenticated user explicitly activates it.
Activation may be invited when it is useful, but it follows the North Star's invitation rules: it is
one-tap-declinable, non-nagging, and never presented as a prerequisite for
using the journal or course.

This means "Day 1 corpus" and "confidential compute" are intentionally different
products until an attested path is ready. OPEN/PERSONAL content may use
the operator-side floor under ADR 0005 and its consent record. INTIMATE remains
skip-only until Decision 6's complete path ships.

## Decision 2 — Provisioning is an asynchronous Creek-owned control plane

Adepthood is a consumer of provisioning, not the cloud orchestrator. It sends
an authenticated, idempotent activation request to a small control-plane
service owned with Creek Vault. The service returns a durable job handle
immediately. Adepthood polls or receives a callback and records progress for the
user without holding an HTTP request or database transaction open.

The control plane owns provider credentials, image rollout, volume creation,
machine lifecycle, credential minting, and cleanup. Adepthood never receives a
cloud-provider credential. The completed job performs a one-time internal
handoff of the vault URL and per-consumer credential into `UserVaultConfig`,
whose existing encrypted-at-rest and never-return rules continue to apply.
Neither value may appear in a job payload visible to the frontend, a log line,
an exception, or analytics.

Retries with the same activation id are idempotent. Concurrent activations for
one account resolve to one allocation. Terminal failure is explicit and
retryable; it degrades to the operator-side floor and never costs the user's
writing.

## Decision 3 — One isolated, scale-to-zero execution environment per activated user

The first implementation uses one provider application and one Creek Machine
per activated account, because that preserves Creek's single-user invariant
without inventing tenancy inside the vault. The Machine has no dedicated IPv4;
the shared control plane performs authenticated dynamic routing.

The reference deployment is Fly.io in a North American region:

- one `shared-cpu-1x` Machine with 1 GB RAM;
- a 1 GB root filesystem;
- a 5 GB encrypted persistent volume;
- zero minimum running Machines;
- start on authenticated demand; and
- application-owned exit after work drains.

Application-owned exit is normative for asynchronous workers. Proxy autostop
alone may see the initiating HTTP request finish while background work is still
running and stop the Machine underneath that work. The worker must drain its
queue, persist the result, and exit itself. Cold starts are an accepted trade
for the MVP; suspend may be evaluated only after correctness under clock and
memory restoration is tested.

The provider and sizes are replaceable implementation choices. The isolation,
durable-volume, scale-to-zero, and control-plane boundaries are the decision.

## Decision 4 — Launch custody is explicit and provider-managed

Creek provisioning contract 2.0 returns a closed `custody_mode`. Ordinary Fly
allocations return `provider_managed` and move directly from `pending` through
`provisioning` to `ready` after the authenticated credential handoff. They do
not create, accept, display, download, or confirm a passphrase, recovery key,
wrapped artifact, or reusable unlock material.

Fly and privileged Adepthood or Creek operators can access the stored bytes and
the service can restart unattended using provider/operator-held material. The
activation UX states that truth before consent and again at readiness. A
historical `wrapped_artifact_only` row records only what the retired schema
claimed; it must never be presented as protection for Fly volume bytes. A
future attested custody mode requires a new explicit contract and ADR rather
than inference from job state or the legacy `attested_confidential` field.

## Decision 5 — The cost floor belongs only to activated vaults

At the reference configuration and Fly.io's published 2026-09-06 prices, the
per-user monthly estimate is:

```text
$0.75                         5 GB persistent volume
+ $0.15 * stopped_fraction   1 GB stopped root filesystem
+ $0.0082 * running_hours    1 GB shared-cpu-1x compute
+ egress + snapshots above the provider allowance
```

That is approximately $0.90 for an allocation that remains stopped, $0.94 at
ten active minutes per day, $1.14 at one active hour per day, $1.86 at four
active hours per day, and $6.67 when always running. The shared 256 MB control
plane is approximately $2.02 per month before traffic. Prices are planning
inputs, not protocol constants; the implementation must expose actual fleet
costs and alerts from provider billing rather than encode these dollar values.

No account that has not activated a vault may incur a per-user Machine or
volume charge. Capacity reservations may be purchased only after measured
usage makes their non-rollover commitment cheaper than on-demand billing.

## Decision 6 — A VM alone is not the intimate-content privacy guarantee

An ordinary cloud VM is isolated from other customers but still operated by
the cloud provider and Adepthood's infrastructure operator. It does not make
INTIMATE plaintext operator-blind. The full promise requires, together:

1. a genuinely user-held key and no operator escrow;
2. client-side ciphertext transit through Adepthood;
3. remote attestation of the measured Creek image;
4. key release only into that attested enclave; and
5. confidential inference for any model that sees INTIMATE plaintext.

None of these properties are supplied by `provider_managed` custody. Until every
item ships and is exercised end to end under a new explicit custody mode,
INTIMATE content stays on the existing skip-only path. Provisioning an ordinary
Fly Machine must never flip that gate or imply otherwise.

## Decision 7 — Revisit the physical hosting shape, not the privacy invariant

Review the one-app/one-Machine reference design when either condition first
occurs:

- 500 activated vaults, so operational cardinality is real rather than
  hypothetical;
- 1,000 provisioned volumes;
- confidential-compute availability materially changes; or
- the rolling three-month vault fleet cost exceeds its approved budget.

A later attested design may pool execution capacity. Its custody, key-release,
tenant-isolation, and deletion guarantees must be specified and proven in a new
decision before Adepthood advertises them. "Pooled compute" may not become
"shared readable corpus" by implementation convenience.

## Decision 8 — New allocations are server-gated and account-scoped

Managed vault creation is disabled by default. Adepthood admits a new allocation
only when its emergency switch is enabled, the complete Creek control/handoff
configuration is usable, and the authenticated account id is present in a
bounded pilot allowlist. The browser, email address, client platform, and any
locally cached flag are never authorities. Disabled, incomplete, and ineligible
states intentionally produce the same authenticated public answer.

The switch governs new activation identities, not custody or recovery. Turning
it off must not strand an activation Adepthood already admitted: status polling,
idempotent retry, authenticated handoff, readiness under explicit
`provider_managed` custody, export, revocation, and deletion remain reachable
under its durable activation id even when the first provider response was lost
before Adepthood learned a job id. An account with no activation row is still
new and remains blocked. Creek's fleet cap is authoritative; Adepthood's
allowlist is a defense-in-depth rollout bound, not a replacement for it.

The operational procedure and rollback matrix live in
[`docs/managed-vault-pilot.md`](../managed-vault-pilot.md).

## Consequences

- Signup stays aligned with the Gift Economy and the North Star's low-friction
  journal floor.
- The recurring storage floor scales with activated managed vaults rather than
  registrations, while compute follows actual use.
- The operator must build and run a new control plane, lifecycle reconciliation,
  billing alarms, and orphan cleanup.
- Cold starts and asynchronous readiness are user-visible and need honest
  progress/error states.
- Managed Fly vaults are operator-readable and restartable without the user;
  they are not described as no-escrow, user-held, or confidential compute.
- Full private Higher-Self behavior remains unavailable for INTIMATE material
  until a separately specified attested path ships.

## Amended by ADR 0009 (2026-10-07)

On 2026-10-07 the owner decided that **the operator cannot read people's
journal entries**.
[ADR 0009](0009-privacy-custody-and-inference-architecture.md) records the
decision. The text above stays as written, because it truthfully describes
the launch service. This section states exactly what changes.

- **Decision 4, launch custody.** `provider_managed` stays an accurate
  description of what an ordinary Fly vault does today: provider-managed
  custody is not operator-blind. It is **decided to stop being an
  acceptable resting place for journal content.** The target under ADR 0009
  is that journal content in a managed vault will be ciphertext under the
  person's user-held key. **Until B13 phases (b) and (c) complete for an
  account, this Decision 4 keeps describing and governing that account's
  journal content, which stays operator-readable.** Provider-managed custody
  stays for operational state (credentials, job state, configuration).
  Vault-local inference that sees plaintext is governed by ADR 0009 Decision
  item 4: it is labelled on each use and is not operator-blind while it
  runs.
- **Decision 6, what a VM is not.** Items 1 and 2 (a user-held key with no
  escrow, and client-side ciphertext through Adepthood) are **decided as
  requirements for all journal content**, not only INTIMATE. Neither is
  implemented yet. Items 3-5 (attestation, key
  release into an enclave, and confidential inference) are **not selected**.
  They return only through ADR 0009's reopen triggers.
- **INTIMATE is unchanged.** It stays skip-only for any remote inference,
  exactly as [ADR 0002](0002-intimate-content-local-routing.md) Decision 1 and
  this record's Decision 6 say. This amendment adds no condition for lifting
  it. Whether device-side inference, which is never remote, may ever process
  INTIMATE is open owner question INTIMATE-DEVICE in ADR 0009, not a decided
  path. Tier inheritance is not changed here either: the owner's D01 decision
  (a review carries its own tier) belongs to B03.
- **Decisions 1-3, 5, 7 and 8** (on-demand activation, the control plane,
  scale-to-zero, the cost floor, the hosting revisit and server gating) are
  unchanged.

Nothing here is a public claim. Each claim waits for B24
([#3076](https://github.com/Geoffe-Ga/adepthood/issues/3076)).

## Amended by ADR 0011 (2026-11-30)

On 2026-11-30 the owner decided what a managed vault is for and how large
it is. [ADR 0011](0011-vault-use-case-and-capacity.md)
([#3877](https://github.com/Geoffe-Ga/adepthood/issues/3877)) records the
decisions. The text above, including the 2026-10-07 amendment, stays as
written. This section states exactly what changes and what does not.

- **The word "confidential" in this record's file name is historical.** The
  file keeps its name, because links depend on it. Creek-Vault ADR-0013's
  "Consumer counterpart" header line still cites this record by its earlier
  title, "Confidential
  vaults are provisioned on demand, not at signup". A managed vault is not
  confidential compute, is not end-to-end encrypted and is not
  operator-blind.
- **Decision 4 and the 2026-10-07 amendment's first bullet.** For a person
  who has activated a managed vault, ADR 0011 decision 5 keeps a working
  plaintext copy in the vault so its passes run unattended. The 2026-10-07
  target of ciphertext under the person's key is withdrawn for the managed
  vault, and Decision 4's `provider_managed`, operator-readable custody
  keeps describing and governing that content, under the safeguards of epic
  [#3885](https://github.com/Geoffe-Ga/adepthood/issues/3885). ADR 0009's
  "Amendment 2026-11-30" section records the exception and lists the
  safeguards. Provider-managed custody is still not operator-blind.
- **Decision 1, against ADR 0011 decision 3 (an opt-in depth).** Unchanged
  and restated: the journal floor never depends on a vault, as here and in
  [ADR 0005](0005-operator-side-ontologization.md). ADR 0011 records as open
  the gap that, since ADR 0009 phase (a), an account with no vault and no key
  gets no classification (`DEPLOYMENT.md:949`;
  [#3880](https://github.com/Geoffe-Ga/adepthood/issues/3880)).
- **Decision 3, against ADR 0011 decision 7.** The reference Machine
  (`shared-cpu-1x`, 1 GB RAM) is kept: the owner's answer is "stay small, go
  incremental". The Machine is not resized for heavy passes; they stay long
  and paced.
- **Decision 7, against ADR 0011 decision 4.** The design target is about
  100 activated vaults. The review triggers (500 activated vaults, 1,000
  provisioned volumes, a material change in confidential-compute
  availability, or three months over the approved budget) stay. The pilot
  allowlist ceiling of 1 to 100 account ids
  ([`docs/managed-vault-pilot.md`](../managed-vault-pilot.md), lines 15-16
  and 128) already matches.
- **INTIMATE is unchanged.** Decision 6 stands: a managed vault does not
  receive INTIMATE content.
- **Decisions 2, 5 and 8** (the control plane, the cost floor and server
  gating) are unchanged.

Nothing here is a public claim. Each claim waits for B24
([#3076](https://github.com/Geoffe-Ga/adepthood/issues/3076)).
