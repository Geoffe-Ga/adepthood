# ADR 0009: Privacy custody and inference architecture

- **Status:** Accepted
- **Decider:** Geoff
- **Decided on:** 2026-10-07
- **Issue:** [#3066](https://github.com/Geoffe-Ga/adepthood/issues/3066)
  (decision D02, with D03 and D05 recorded as owner questions below)
- **Implementation epic:** [#3067](https://github.com/Geoffe-Ga/adepthood/issues/3067)
  (B13); the alternative [#3068](https://github.com/Geoffe-Ga/adepthood/issues/3068)
  (B14) is not selected
- **Release gate:** [#3076](https://github.com/Geoffe-Ga/adepthood/issues/3076)
  (B24). This record unlocks no public claim.
- **Amends:** [ADR 0002](0002-intimate-content-local-routing.md) Decisions 2-4
  and [ADR 0007](0007-demand-provisioned-confidential-vaults.md) Decisions 4
  and 6, plus Creek-Vault ADR 0005, Creek-Vault ADR 0006 and Creek-Vault ADR
  0007. **Supersedes** Creek-Vault ADR 0014 for journal content only.
- **Machine-readable twin:** [`0009-architecture-scorecard.json`](0009-architecture-scorecard.json),
  validated by `backend/tests/test_custody_decision_record.py`.
- **Who decided what.** Geoff made this decision on 2026-10-07. An agent cannot
  ratify a privacy posture, and none did: an agent wrote down the owner's
  decision, scored the options and drafted the plan. Wherever this record and
  the owner's decision text disagree, the owner's text governs. On
  2026-10-14 the owner answered budgets and reviewers for now (see "Budget
  and staffing" and "Reviewers"); staffing figures, any future independent
  reviewer and the rest of D03 (pairing, revocation, death or incapacity,
  support requests, shared devices and export) are still open, and are listed
  as open questions; the recovery factors are Decision item 11.
- **Amended 2026-10-20 by the owner (`owner:2026-10-20#attested-inference-pool`),
  on the decision recorded at
  [Creek-Vault#1849](https://github.com/Geoffe-Ga/Creek-Vault/issues/1849).**
  Decision items 3 and 4 now admit a vendor-attested inference runtime
  verified under Creek-Vault ADR-0016 Decision 3, and D05 is reopened for the
  inference leg only, with explicit waivers of its nonce-freshness and
  hostile-host-lab conditions (the 2026-10-21 bullet below adds the waiver of
  condition (f), so the waivers in force are the three the "Confidential
  compute (D05)" section records). The selection stays Option BD and the status
  stays Accepted on 2026-10-07; nothing about stored content, key custody or
  recovery changes, and this record still unlocks no public claim. Creek-Vault
  ADR-0016 takes effect only once this amendment merges.
- **Amended 2026-10-21 by the owner
  (`owner:2026-10-21#attested-vendor-and-waivers`), on the decision recorded
  at [Creek-Vault#1896](https://github.com/Geoffe-Ga/Creek-Vault/issues/1896).**
  The vendor is **Privatemode, operated by Edgeless Systems GmbH from Bochum,
  Germany**; Creek-Vault ADR-0016 Decision 3.3 condition (f) is waived on
  vendor-asserted evidence; and its conditions (c) and (e) are waived with the
  substitutes recorded in "Confidential compute (D05)" below. Creek-Vault
  ADR-0016 reached `Accepted` on the owner's 2026-10-20 answers to its
  Decision 0 (Q1 Yes, selecting O5 and accepting the R7 deviation explicitly;
  Q2 option (i)), and it still takes effect only once this amendment merges.
  Creek-Vault ADR-0016 Decision 5 is untouched, exactly as decided: INTIMATE
  content never reaches the pool, by any route, including the `default` rescue
  path.
- **Amended 2026-10-27 by the owner (`owner:2026-10-27#reviewer-gates-waived`),
  release decision R5-1 in
  [`prompts/claude-comms/2026-10-27-release-decisions.md`](../../prompts/claude-comms/2026-10-27-release-decisions.md).**
  The four independent reviews in "Reviewers" stop being phase gates; see
  "Amendment 2026-10-27: reviewer gates waived by owner" below. No review has
  happened, every claim boundary stands, and this record still unlocks no
  public claim.
- **Amended 2026-11-30 by the owner (decisions 5 and 5a,
  [ADR 0011](0011-vault-use-case-and-capacity.md),
  [#3877](https://github.com/Geoffe-Ga/adepthood/issues/3877)).** An
  activated managed vault keeps working plaintext and is operator-readable,
  as an explicit exception to Decision item 1, accepted only with the
  safeguards of epic [#3885](https://github.com/Geoffe-Ga/adepthood/issues/3885);
  see "Amendment 2026-11-30" below. Item 1 still governs Adepthood's own
  stores, the selection stays Option BD, and this record still unlocks no
  public claim.
- **Amended 2026-12-22 by the owner
  ([#3816](https://github.com/Geoffe-Ga/adepthood/issues/3816), open question
  1, answered yes).** The vault's voice pass relays the writer's own provider
  key exactly as classification does; see "Amendment 2026-12-22" below.
  Custody, storage and deletion of the stored key are unchanged, and this
  record still unlocks no public claim.

## Context

Measured on branch `w34/B12` (main plus wave 34d), 2026-10-07:

- **The server holds every key.** `backend/src/services/journal_encryption.py`
  reads its MultiFernet keys from the env var `JOURNAL_ENCRYPTION_KEYS`
  (`KEYS_ENV_VAR`). `EncryptedString` encrypts on write and decrypts on
  every ORM read in the server process. `encrypt(plaintext)` and
  `decrypt(value)` take no per-person key. Two guards hold that baseline
  structurally, over the in-scope journal columns of the scorecard's
  `journal_scope_proposal`:
  - `test_custody_codec_has_no_per_principal_key` checks that every one of
    those columns is still typed `EncryptedString` under the per-person-key-free
    codec;
  - `test_server_env_keys_alone_recover_every_in_scope_journal_column` writes
    a canary to each on a real database and recovers it with nothing but the
    env key.

  Both are built to fail when B13 phase (c) moves a journal column to
  client-held ciphertext.
- **That covers 23 columns across 11 tables.** The count comes from
  `services/encryption_inventory.py::encrypted_columns()`. The comment in
  `models/_prose_repr.py`, "13 across 8 tables", is stale. B02's raw canary
  `test_every_encrypted_column_stores_ciphertext` proves that the env keys
  alone recover every one of them. `test_the_pinned_inventory_is_exactly_what_the_schema_encrypts`
  and `test_every_encrypted_table_has_a_row_factory` keep that parametrization
  from shrinking. The columns are:
  `completionsuggestion.anchor_text`, `completionsuggestion.label`,
  `corpusfragment.content`, `corpusfragment.embedding`, `feedbacknote.body`,
  `feedbackreport.actual`, `feedbackreport.expected`, `feedbackreport.intent`,
  `feedbackreport.summary`, `journalentry.message`,
  `journalentry.praxis_shown`, `journalentry.title`, `journalentry.vault_tags`,
  `marginalia.anchor_text`, `marginalia.essay`,
  `marginalia.essay_related`, `marginalia.note`, `marginalia.past_note`,
  `practicesession.insight`, `practicesession.reflection`,
  `promotedquote.anchor_text`, `promptresponse.response`,
  `uservaultconfig.api_key`, `vaultclassificationkey.api_key`.
- **Content-derived plaintext sits beside them.** The `DERIVED_FROM_PROSE`
  group of `_PLAINTEXT_COLUMNS` in `backend/tests/test_column_classification.py`
  lists the columns that hold it. Among them are the corpus frequency
  weights, and the entry's tier, classification, tag and reflection scope. The
  corpus embedding and the entry's vault tags were among them until #3263
  encrypted both (as `EncryptedJSONList`, ciphertext of their JSON under the
  same codec); they are now in the inventory above and in the scorecard's
  in-scope set. Completion detection output is a separate, non-textual
  derived store (`completionsuggestion.completed_units` and `completed_on`).
- **Server AI reads plaintext.** `services/botmason.py::resolve_chat_api_key`
  used the person's own key (BYOK) when one was sent, and otherwise **the
  server's own `LLM_API_KEY`**, so BotMason credits paid for cloud calls made
  with the app's key. Phase (a)'s first slice (#3067) has since removed that
  fallback; see Decision item 4. The following all run server-side on decrypted
  prose: corpus ingest and classification, frequency classification,
  marginalia and essays, completion detection, transcription, and
  `services/creek_vault_reflect.py`.
- **The web build is the only client that ships** (see the `APP_BASE_URL` row
  in `DEPLOYMENT.md`). The operator's nginx serves it. When this record was
  written the CSP was report-only; phase (b)'s first slice has since made it
  enforced (see "Client delivery and update trust"). Native targets are configured in
  `frontend/app.json` and `frontend/eas.json` but are not shipped. On web,
  `frontend/src/storage/secureStringStore.ts` keeps secrets in localStorage.
- **Ordinary-Fly vaults are operator-readable by ratified decision.**
  Creek-Vault ADR 0014 and [ADR 0007](0007-demand-provisioned-confidential-vaults.md)
  Decision 4 both say so, and in the words this record keeps wherever the
  status quo is described, provider-managed custody is not operator-blind.

The issue's draft recommendation was "A for the beta, with B+D as a
feasibility track". **The owner rejected it** on 2026-10-07 and asked for the
hard line to start now rather than as a deferral after the beta.

## Decision

**Selected: Option BD**: user-held keys (B) plus device-side and
vault-local inference (D), with BYOK cloud as an explicit opt-in.

Items 1-5 are the owner's 2026-10-07 decision. Items 6-14 are the owner's
answers to this record's follow-up questions, given the same evening.

1. **Decided premise: the operator cannot read people's journal entries.**
   (`owner:2026-10-07#B12-premise`) This premise governs **stored** journal
   content and every prose derivative of it, and the BYOK and device paths
   of inference. It does **not** cover credit-funded processing in a managed
   runtime while that processing runs (item 4). The derivatives are the
   in-scope `EncryptedString` columns (item 9) and the `DERIVED_FROM_PROSE`
   plaintext.
2. **Decided: keys are to be user-held, with no operator escrow.**
   (`owner:2026-10-07#B12-premise`) Under the target, keys are generated on
   the person's device and the server stores ciphertext and public
   parameters only. No operator-held decrypt capability will exist in the
   protected path, and there will be no operator-assisted recovery. It
   follows directly that **an account or password reset cannot recover the
   data key**. Recovery itself is item 11.
3. **Cloud models are used only with the person's own key.**
   (`owner:2026-10-07#B12-cloud-byok`) Anthropic, OpenAI and any other cloud
   model are to be reached only when the person adds their own key in
   Settings (BYOK). Under the decision, without such a key **none of their
   data will reach a cloud model**, and the app's own cloud key will never
   carry a person's journal content. How finely BYOK consent is granted (per
   key, per feature or per call) is not decided; see open question
   BYOK-CONSENT.

   **Decided exception, 2026-10-20
   (`owner:2026-10-20#attested-inference-pool`):** a vendor-attested runtime
   verified under Creek-Vault ADR-0016 Decision 3 may be reached with the
   app's own credential, because the vendor cannot read what it carries,
   which is vendor-asserted under the waiver of condition (f) below and not
   verified by us. The definition of a cloud model above is unchanged, and
   this exception widens nothing else: Anthropic, OpenAI and every other
   ordinary cloud model still need the person's own key, and a runtime
   qualifies only while the vault verifies its attestation per connection
   against the vendor's published measured image, under Creek-Vault ADR-0016
   Decision 3 items 1 and 2. What the exclusion of the vendor itself rests on
   is Decision 3.3 condition (f), reproducible builds rebuilt from source
   before each re-pin, which Creek-Vault ADR-0016 records as unverified for
   either candidate vendor, and which the owner waived on 2026-10-21
   (`owner:2026-10-21#attested-vendor-and-waivers`): vendor-asserted evidence
   is accepted in place of independent verification. That exclusion is
   therefore **vendor-asserted** wherever this record or anything downstream
   of it describes it, because a waiver of independent verification is not a
   claim that verification happened. The credential is a per-activation
   vendor key with the dollar and token caps of Creek-Vault ADR-0016
   Decision 3 item 4, not the app's cloud key. That record documents the cap
   mechanism on one vendor's admin API and holds that a vendor without
   per-key caps fails the item, so whether the chosen vendor offers
   per-activation caps is **to be confirmed by the Creek build issue**
   ([Creek-Vault#1896](https://github.com/Geoffe-Ga/Creek-Vault/issues/1896)):
   if it does not, the choice returns to the owner rather than proceeding
   without the brake.

   **The vault dials the vendor, not our server.** The managed vault reaches
   the runtime from inside the vault process, over its own pinned boundary
   (Creek-Vault ADR-0016 Decision 3 item 1), carrying writing the vault
   already holds. This exception admits no call from adepthood's server to the
   vendor: a server-side call would put the plaintext back in the place item 1
   of this record exists to keep it out of, and it is not permitted here.

   **The vendor, decided 2026-10-21
   (`owner:2026-10-21#attested-vendor-and-waivers`):** Privatemode, operated
   by Edgeless Systems GmbH from Bochum, Germany, chosen over Tinfoil, Inc. of
   San Francisco, California for the EU jurisdiction, which is the reason the
   option exists at all. The choice also fixes the deployment shape:
   Privatemode's Python path is a proxy container, so it runs as a **loopback
   sidecar in each vault image** with one pinned egress destination, and the
   attestation is verified inside the vendor's client code rather than ours.
   That is one more moving part in every image, and it is recorded here rather
   than discovered later.

   **The exception and the waivers are bound to this vendor.** The exception
   above, and all three waivers recorded in "Confidential compute (D05)"
   below, apply to **Privatemode, operated by Edgeless Systems GmbH, and to
   no other vendor**. Another vendor, or any other jurisdiction under
   Creek-Vault ADR-0016 Decision 3.3 condition (h), is **a new owner
   decision** and inherits none of these waivers: the owner chose this vendor
   for the EU jurisdiction, so a successor who swapped it out under this
   record would be discarding the reason the choice was made. Tinfoil, Inc.,
   under United States jurisdiction, is the specific swap this clause exists
   to stop happening silently.

   **INTIMATE is untouched by this exception.** Creek-Vault ADR-0016 Decision
   5 stands exactly as decided, and nothing in this amendment reaches it:
   INTIMATE content never reaches the pool, by any route, including the
   `default` rescue path. No per-use label may imply otherwise.

   **BYOK calls go from the person's device straight to the vendor.** This
   follows directly from the premise. If the server relayed a BYOK call, it
   would see the plaintext it forwards. So, under the target, the person's
   key and the content of a BYOK call will not pass through our server.

   **Known gap until phase (a) lands:** today the client sends the person's
   key to our backend in the `X-LLM-API-Key` header
   (`frontend/src/api/index.ts`) for resonance passes, letters and completion
   detection. The relay path in
   `services/botmason.py` is: the header, then `resolve_chat_api_key`
   (validates and returns the key), then `_resolve_api_key`, then the
   server-side vendor call in `_call_openai` / `_call_anthropic`. So the
   server sees both the key and the plaintext on every relayed BYOK call.
   Those three still relay because their prompts are assembled from
   server-held context (earlier entries, earlier letters, the person's
   habits) and their results are stored with receipts the server observed;
   how to move them is an open owner decision.

   **Managed vault + BYOK (amended 2026-10-16, #3437; see
   [the amendment](#amendment-2026-10-16-managed-vault--byok)).** For a
   vault-bound writer whose managed vault accepts a writer's key, the key
   travels device -> adepthood -> vault, per request, for vault-bound
   operations: a relay, like the known gap above. The vault, not adepthood,
   then sends the writing to the writer's own vendor.

   **Narrowed by phase (a)'s second slice (#3067): page reading.** With the
   person's key, the device sends a page straight to that key's vendor
   (`frontend/src/api/byokDirect.ts`). The page-read route declares no
   `X-LLM-API-Key` header, so a key sent to it by an old client is not read
   or forwarded. Our server is asked only a content-free admission question
   (`POST /journal/transcribe-page/direct-admission`), so the operator's
   incident switch (`PRIVACY_SUSPEND_EXTERNAL_AI`) still stops the call. The
   exit test is `backend/tests/security/test_byok_only_cloud.py`. The
   question carries the page's declared tier and nothing else; any tier but
   `personal` or `public` is refused 403 `tier_refused`, so the server never
   admits an Intimate page (#3059 AC15,
   `backend/tests/security/test_transcription_tier_refusal.py`).
4. **BotMason credits pay for non-cloud inference only.**
   (`owner:2026-10-07#B12-credits`, `owner:2026-10-07#followup-runtime`)
   That means the vault-local model (B05,
   [Creek-Vault#1849](https://github.com/Geoffe-Ga/Creek-Vault/issues/1849))
   or a **managed no-retention runtime we run, or a vendor-attested runtime
   verified under Creek-Vault ADR-0016 Decision 3**. Under the decision, credits
   will never pay for a call made with the app's cloud key. The vendor-attested
   runtime was added on 2026-10-20 (`owner:2026-10-20#attested-inference-pool`)
   and is not a cloud model under item 3's decided exception.

   **Closed by phase (a)'s first slice (#3067), with #3096: the app-key
   fallback.** Before that slice, when no BYOK key was sent,
   `services/botmason.py::_resolve_api_key` fell back to the server's
   `LLM_API_KEY`, so a credit-funded request carrying journal content reached
   a cloud vendor on the app's account. Now `_resolve_api_key` has no
   fallback: a request without the person's own key is answered by their
   vault where one is bound, and is otherwise refused `llm_key_required`
   before any client is built (#3096). The exit test is
   `backend/tests/security/test_byok_only_cloud.py`. Until the vault-local
   model or the managed runtime is live, credits buy no app-provider
   inference; that is the feature loss Decision item 12 accepts.

   **Known gap, escalated to the owner: a vault-answered request is not
   proven non-cloud.** Credits pay only when the caller's vault answers; whether the vault itself uses a cloud model is the vault's boundary (`CREEK_DOWNSTREAM_MODEL`, under the Creek deployment's `CREEK_CLOUD_CONSENT`), and is not yet verified per receipt. A managed vault whose Creek deployment sets
   `CREEK_CLOUD_CONSENT` could therefore answer a credit-funded request
   from a cloud model on a key the operator holds. Closing it needs either a
   vault contract field that reports a local route per answer, or credit
   admission limited to vaults the person connected themselves; the owner
   decides which.

   **Updated 2026-10-16 (#3437; see
   [the amendment](#amendment-2026-10-16-managed-vault--byok)):** a vault answer
   powered by the writer's own key is cloud inference **by the writer's own
   key**, through their vault, and is labelled that way on each use. It is paid
   by that key, not by credits, so it is outside this credit gap.

   **Honest limit, decided by the owner:** processing in a managed
   no-retention runtime we run is **not operator-blind while it runs**. The
   runtime sees the plaintext it processes and stores none of it. The same
   holds for a vault-local model on an ordinary-Fly managed vault. Every such
   use is **labelled clearly each time**, for example "processed on
   Adepthood's private server, not stored". The per-use label is a phase (a)
   requirement.

   **Honest limit for the vendor-attested runtime, decided 2026-10-20
   (`owner:2026-10-20#attested-inference-pool`):** this leg is held to the
   operator-blind target rather than exempted from it, and under the decision
   that target is neither met nor certified today. Plaintext exists in the
   vault process and inside the vendor's enclave, and under Creek-Vault ADR-0016
   Decision 3 item 1 it crosses no network in the clear, which that record
   names as its R7 deviation: ciphertext-only egress inside an
   attestation-bound channel, in place of no egress. The host and the
   operator are excluded from the enclave by hardware, under the vendor's
   attestation chain and not an operator-held trust root, so Creek-Vault
   ADR 0006's trust-root caveat does not apply to it. Both that exclusion and
   the clear-network claim before it are **vendor-asserted** under the waived
   condition (f), and neither is verified by us: they hold for exactly as long
   as the vendor's assertion does. The operator still chooses the vendor and
   holds the pin. The vendor keeps request metadata under Creek-Vault
   ADR-0016 Decision 3.3 condition (g), which is disclosed, not withheld, and
   reviewed under B11. Every such use is **labelled clearly each time**, for
   example "processed in an attested private enclave run by `<vendor>`, not
   stored". The per-use label is a phase (a) requirement, and no public claim
   follows from any of this until B24 certifies it.

   **Grounding embeddings, decided 2026-10-21 (Q2 option (i),
   `owner:2026-10-21#attested-vendor-and-waivers`):** Creek-Vault ADR-0016's
   second owner question asks whether a managed vault's grounding embeddings
   may be computed in the pool, and the answer is its option (i): they may.
   Under O5 that answer carries a condition, and this record admits it on that
   condition and no other: the embedding model is **inside the attested
   measurement set**, which is what makes an embedding call the same kind of
   call as a reflection. Where it is not, the managed vault stays ungrounded,
   which is that record's option (iii). An embedding is computed from the same
   prose as a reflection, so it takes the same per-use label, the same credit
   payee under this item, and the same INTIMATE refusal, and widens nothing
   else. A managed vault's vectors then come from the vendor's model, which is
   Creek-Vault ADR-0004's business; this amendment moves no adepthood-side
   embedding into the pool, and adepthood's own corpus embedding column stays
   in the in-scope set of Decision item 9.
5. **The web caveat is stated per platform.** (`owner:2026-10-07#B12-web`)
   User-held keys apply on every platform. The guarantee is strongest on
   native apps. On web it rests on trusting the code we serve, mitigated by
   signed or pinned builds. Public claims are scoped per platform (see
   "Per-platform claim scoping").
6. **Web protection: CSP plus SRI now, signed builds later.**
   (`owner:2026-10-07#followup-web-anchor`) The web client moves from a
   report-only CSP to an **enforced** CSP with Subresource Integrity. Signed
   builds come later. CSP and SRI narrow injected and third-party script,
   but both are served by us. They do **not** stop the operator from serving
   a different bundle, so until signed builds ship, operator protection on
   web still rests on trusting the served code.
7. **No web enrolment until the web protection ships.**
   (`owner:2026-10-07#followup-web-enrol`) A web account may not enrol in
   user-held keys until enforced CSP plus SRI is live.
8. **Web first; native later.** (`owner:2026-10-07#followup-native`)
9. **Scope: the proposed split.** (`owner:2026-10-07#followup-scope`)
   In scope: journal entries and titles, reflections (marginalia notes and
   essays), practice reflections, prompt responses, and the corpus
   fragments, completion suggestions and promoted quotes derived from them.
   Out of scope: feedback notes and reports, and the stored vault API key.
   The scorecard's `journal_scope_proposal` holds the exact columns.
10. **Migration is opt-in for everyone, for now.**
    (`owner:2026-10-07#followup-migration`) No account is moved without
    choosing to be. The retirement date for server-held keys stays open
    (MIGRATION-RETIREMENT).
11. **Recovery: a recovery phrase plus the person's passphrase.**
    (`owner:2026-10-07#followup-recovery`) The person writes the recovery
    phrase down. Either factor unlocks the data key. **Losing both means the
    data is gone**, and the person agrees to that up front at enrolment.
    Pairing, revocation, death or incapacity, and what support may do on a
    malicious request stay open under D03.
12. **Feature loss: ship phase (a) now and tell people plainly.**
    (`owner:2026-10-07#followup-feature-loss`)
13. **The BYOK provider key on web is kept encrypted under the user-held
    key.** (`owner:2026-10-07#followup-byok-web`) Until an account enrols,
    there is no user-held key to wrap it with. That is one more reason
    phase (b) puts web protection first.
14. **Primitives are proposed, not final.**
    (`owner:2026-10-07#followup-primitives`) The proposal is libsodium
    sealed boxes and XChaCha20-Poly1305. The cryptography reviewer has to
    confirm it before phase (b) enrols anyone.
15. **Nothing is claimed yet.** This record approves an architecture. It
    unlocks no public privacy claim, and every claim still passes B24
    ([#3076](https://github.com/Geoffe-Ga/adepthood/issues/3076)).

**Consequence the owner asked to surface.** Migration is opt-in (item 10),
web may not enrol before CSP plus SRI (item 7), and native comes later
(item 8). Together these mean **nobody can enrol in user-held keys until the
CSP and SRI work ships**. Phase (b) therefore starts with that work.

## Amendment 2026-10-16: managed vault + BYOK

- **Decider:** Geoff (owner decision, 2026-10-16, recorded on
  [#3437](https://github.com/Geoffe-Ga/adepthood/issues/3437)). The text of
  items 3 and 4 above is kept as decided on 2026-10-07; each now carries a
  short pointer here.
- **Paired record:** Creek-Vault ADR 0015 (request-scoped BYOK on managed
  vaults, [Creek-Vault#1873](https://github.com/Geoffe-Ga/Creek-Vault/issues/1873)).

**The owner's decision, verbatim in intent:** "When the user chooses to BYOK
from Anthropic or OpenAI, and a managed vault is activated, the expected
behavior is that cloud model's output is generated informed by the creek vault
voice draft pipeline, with the key being the method that a draft is generated
and that the 3rd party BYOK is also what powers it when new entries and
uploads are classified and onboarded into the vault generally."

**Why.** A managed-vault writer had no working Resonance at all: managed
vaults refuse cloud consent (Creek-Vault#1864), the vault-local model
(Creek-Vault#1849) has not shipped, and a vault-bound pass ignored the writer's
key (#3258). The voice pipeline and the corpus live in the vault, so the vault,
not adepthood, has to assemble the prompt; the device cannot reach a managed
vault directly, because adepthood holds the vault credential.

**What changes.**

1. **The key travels device -> adepthood -> vault, per request.** For a
   vault-bound writer whose vault's handshake advertises the key's vendor
   (`request_key_providers`, Creek contract 0.18), adepthood relays the
   `X-LLM-API-Key` value to the vault in `X-Creek-Provider` /
   `X-Creek-Provider-Key` on the vault's model routes only: reflections,
   letters, and the classification pass that onboards new entries and
   uploads. The vault writes with the writer's own vendor, through its own
   grounding and voice pipeline. No other vault call carries the key, and a
   vault that does not advertise the vendor (a self-connected or older vault)
   is not sent it.
2. **The key pays.** Such a reading or letter takes no BotMason credit; a
   writer with a key and an empty wallet is served. A failed pass rolls back
   exactly as an app-provider BYOK pass does.
3. **The boundary is unchanged.** The writer still dials only their vault;
   the vault dials the vendor (the #3161 matrix,
   `backend/tests/security/test_ai_boundary_network_matrix.py`). Completion
   detection has no vault capability, so a vault-bound pass still skips it.
4. **INTIMATE content is not sent with a BYOK key, whatever the boundary.**
   The privacy floor (`admits_egress`) refuses before any key is relayed; the
   vault forces any INTIMATE work it is asked for onto its local model or
   refuses it (Creek-Vault ADR-0015).
5. **The key is not logged, persisted, echoed, or written to telemetry.** It
   travels in `VaultProviderKey`, whose renderings redact it and which refuses
   to pickle; a canary key is swept from responses, every log record and every
   table (`test_a_relayed_key_is_never_logged_persisted_or_echoed`). It ends
   with the request: a pipeline continuation the request leaves running starts
   in a context with the key cleared, so off-request work goes keyless.

   **Classification admission (#3550, implementation clarification).** A due,
   unstarted classification is submitted while the original journal/import
   request can still relay its key, including a queued follow-up. The submit
   keeps the adapter's bounded deadline and its returned durable handle is
   committed before keyless continuation polls it; a spent foreground polling
   clock does not discard that admission opportunity. An already-admitted job
   retains its identity and is never submitted a second time. The existing
   stage intervals and scheduler compare-and-swap still apply. Polling,
   retries, scheduler runs and restart recovery remain keyless. No provider
   key is added to a continuation or to stored state, and this clarification
   changes no custody decision.

   **Amended 2026-11-01 (R1-1; see
   [the amendment](#amendment-2026-11-01-a-stored-key-for-background-classification-r1-1)).**
   For an account that has not enrolled in user-held keys, the key is now also
   kept in one encrypted column so that background classification can use it.
   The two paragraphs above are kept as decided.
6. **Labelled on each use.** Before a reading or letter the price line says
   "Your vault will write this {reading|letter} with your own
   {Anthropic|OpenAI} key. Your key pays for it, not your BotMason messages.";
   after a reading the receipt's payment route says "Paid by your own
   {Anthropic|OpenAI} key, through your vault", from `own_key_vendor`. The client
   learns the vendors from `GET /user/vault-key-vendors`, its own read, and
   asks only for a key holder on the vault route. The usage snapshot still
   never resolves or dials a vault. A failed vendor read shows the credit
   price, never a key that might not pay.

**The honest limit.** Item 1's premise does not cover this path: adepthood
relays the key and the plaintext, and the managed vault processes the writing
in plaintext while it runs, as Creek-Vault ADR 0014 describes. Neither is
operator-blind while the request runs. The operator's own cloud key still
carries no journal content (item 3 stands for that), and credits still pay
only for vault answers that do not use the writer's key.

## Amendment 2026-11-01: a stored key for background classification (R1-1)

- **Decider:** Geoff (owner). Release decision R1-1 (2026-10-27): "Option 2
  of #3550: keep the writer's key encrypted beyond the request, so background
  classification can use it." On 2026-11-01 the owner confirmed the split
  proposed on [#3578](https://github.com/Geoffe-Ga/adepthood/issues/3578):
  "Split: un-enrolled stored server-side; enrolled stay user-held." Both are
  recorded in
  [`prompts/claude-comms/2026-10-27-release-decisions.md`](../../prompts/claude-comms/2026-10-27-release-decisions.md)
  (R1-1 and its 2026-11-01 addendum, R1-1a).
- **Paired record:** Creek-Vault ADR-0015, amendment 2026-11-01. Creek's
  custody does not change: it still holds a key for one request and keeps
  nothing.
- **What it amends:** item 5 of the 2026-10-16 amendment above ("It ends with
  the request" and "No provider key is added to a continuation or to stored
  state"). That text is kept as decided and now carries a pointer here.

**Why.** Under the 2026-10-16 amendment, only the request that relays the
writer's key could submit classification with it (#3550). Every later
classification submit ran keyless and fell to the vault's rules floor, which
lands `incomplete` (#3577). That covered the bounded retries of an admission
whose answer was lost, a queued successor started by the detached
continuation, work resumed after an adepthood restart, re-admission after a
Creek restart (Creek fails a job whose worker is gone, and adepthood re-admits
it), and a save from a device that sent no key. The writer had brought a key
for exactly this work.

**What changes.**

1. **The split.** An account that has **not** enrolled in user-held keys may
   have its BYOK provider key stored server-side: encrypted at rest,
   server-decryptable, and used only for background vault classification. An
   **enrolled** account keeps its key user-held (Decision item 13), and the
   server holds no copy it can read. That account's background classification
   waits for its next online session, when the device relays the key as it
   does today; until then its background submits stay keyless (the rules
   floor), as all accounts' were before this amendment.
2. **Nobody can enrol today** (Decision item 7: no web enrolment before
   enforced CSP plus SRI), so in practice every account is on the un-enrolled
   path. **At enrolment, the stored key is deleted server-side.** Phase (b)'s
   enrolment step must call
   `services/vault_classification_key.py::retire_on_enrolment` when it records
   the enrolment. That call deletes the row before the account counts as
   enrolled, so no server-readable copy outlives it. The deletion is pinned by
   `test_enrolment_deletes_the_stored_key_and_background_goes_keyless`. An
   enrolment path that does not call it is a defect against this record.
3. **Storage.** The key is kept in one column,
   `vaultclassificationkey.api_key`, one row per account. It uses
   `EncryptedString`, the codec that already protects the journal and
   `uservaultconfig.api_key`; no new cryptography was added. A key is never
   written while at-rest encryption is unconfigured, so the column never holds
   plaintext. The vendor is a closed vocabulary. The row's renderings redact
   the key (`ProseRedactingRepr`). No response schema carries it. The data
   export omits the table, with a stated reason. Nothing logs it, and nothing
   sends it to telemetry or error monitoring. It is erased with the account
   (deletion policy and `ON DELETE CASCADE`). Decision item 9 already puts
   credentials out of the journal scope, so the scorecard lists this column
   out of scope beside the vault credential.
4. **When it is kept.** The key is kept only at a classification admission
   that relays the writer's key, and only when the vault's handshake advertises
   that vendor in `request_key_providers`. A key the vault would not spend is
   not kept. A different key relayed later replaces the stored copy in place.
5. **When it is used.** Only the pipeline's classification submit uses it,
   and only for the run's own account (`user_id` from the run, never from a
   request), when the request carries no key of its own. That covers the
   scheduler's keyless save, the detached continuation's retries and queued
   successors, and restart recovery. The key is read from its row at the
   moment of sending and relayed in Creek's `X-Creek-Provider` /
   `X-Creek-Provider-Key` headers. The vault client still attaches it only
   when the vault advertises that vendor. Otherwise the submit is keyless (the
   rules floor), unchanged. The continuation still starts in a context with no
   key (`keyless_context`), so no task holds the key. Polling, linker stages
   and every non-classification call carry none. Reflections, letters and
   completion detection keep the per-request relay
   (`services/creek_vault_relay.py`) and never read the stored copy.

   **Amended 2026-12-22 (#3816; see
   [the amendment](#amendment-2026-12-22-the-voice-pass-relays-the-writers-key-as-classification-does)).**
   The voice pass is now used the way classification is. The item above is
   kept as decided.
6. **When it is deleted.** Each of these deletes the stored copy, after which
   the next background submit is keyless:
   - The writer removes or replaces the key on their device. The device calls
     `DELETE /user/vault-classification-key`. A replacement key is stored the
     next time it is relayed for a classification admission.
   - The writer disconnects their vault.
   - The vendor rejects the key (Creek contract 0.26
     `failure_code: request_key_rejected`). The run lands `failed` as #3600
     decided, and the copy is deleted in the same transaction, so a refused
     key is never spent again.
   - The account enrols (item 2).
   - The account is deleted.
7. **Labels stay truthful.** Classification is not billed (R1-2), so it has no
   payer label. A background run on the stored key spends the writer's own
   key, so the key-refused notice (#3595) still names the writer's provider
   and the writer's key. The reflection and letter receipts (#3591) are
   unchanged, because the stored copy never pays for them.
8. **INTIMATE is unchanged.** A stored key reaches only the vault's
   corpus-level classification pass. The vault routes INTIMATE fragments
   locally or leaves them unclassified, as Creek-Vault ADR-0015 decided, and
   never hands them to the writer's provider.

**The honest limit: this path is not operator-blind.** The operator holds the
codec key, so the server's environment keys alone decrypt the stored copy. A
stolen database alone does not expose the key, but a stolen database together
with those environment keys does, and so does the operator. That is wider than
the 2026-10-16 amendment, which kept the key nowhere. The privacy policy
discloses the copy and who can read it
(`test_the_policy_discloses_the_stored_provider_key_and_who_can_read_it`). Any
public copy about it must say plainly that the operator can read it, and every
claim boundary in "What this record does not unlock" stands.

**Tests.** The canary sweep
`test_a_relayed_key_is_never_logged_persisted_or_echoed` is rewritten. The key
may now rest only in its encrypted column: a raw sweep of every column of every
table, read past the codec, never finds it, and the column decrypts to it.
`tests/security/test_stored_classification_key.py` pins retention, use,
vendor gating, each deletion and cross-account isolation. The isolation tests
check that one account's background classification never relays another
account's key.

**Consequences.**

- An un-enrolled writer's vault sorts with their own key after the request
  ends. A save from a second device without the key is also sorted with it.
- Removal reaches the server only when the device can. If the device cannot
  delete the copy, Settings says so and asks the writer to remove the key
  again. Until that delete succeeds, the copy stays usable for background
  sorting.
- A rejection that lands after the writer has already replaced the key can
  delete the replacement. The failure is closed: the next keyed admission
  stores the replacement again, and background sorting is keyless until then.

## Amendment 2026-11-30: an activated managed vault keeps working plaintext, under access safeguards

- **Decider:** Geoff (owner), decisions 5 and 5a of 2026-11-30, recorded in
  [ADR 0011](0011-vault-use-case-and-capacity.md)
  ([#3877](https://github.com/Geoffe-Ga/adepthood/issues/3877)). The text of
  item 1, the 2026-10-07 amendment on ADR 0007 Decision 4, the "Amended
  records" bullet on Creek-Vault ADR 0014 and phases (c) and (d) is kept as
  decided on 2026-10-07.
- **Paired record:**
  [Creek-Vault ADR-0019](https://github.com/Geoffe-Ga/Creek-Vault/blob/main/creek-tools/docs/architecture/ADR/0019-managed-vault-use-case-and-capacity-envelope.md)
  ([Creek-Vault#2209](https://github.com/Geoffe-Ga/Creek-Vault/issues/2209)),
  which amends Creek-Vault ADR-0014 to match.

**The decision.** On 2026-11-30 the owner decided that a managed vault
processes plaintext at any time, and that operator access to it is mitigated
rather than excluded. Decision 5: the reading happens "in the vault, any
time: the vault keeps a working plaintext copy (or its own key), so
background passes run unattended". Decision 5a: "mitigate as far as
possible", with the safeguards listed below.

**What changes.**

1. **Item 1's premise still governs Adepthood's own stores**: the in-scope
   `EncryptedString` columns (item 9) and the `DERIVED_FROM_PROSE`
   plaintext. Phases (a)-(c) keep their aim for those stores.
2. **An activated managed vault is an explicit exception.** For a person who
   has activated a managed vault, their content is stored in that vault
   readable by the operator, under `provider_managed` custody as Creek-Vault
   ADR 0014 describes it. The 2026-10-07 target that journal content reach a
   managed vault only as ciphertext under the person's key is withdrawn for
   the managed vault. The option's cost, in the decision sheet's own words:
   "The operator cannot read your journal" is not true at rest in the vault.
3. **The exception is accepted only together with the safeguards of epic
   [#3885](https://github.com/Geoffe-Ga/adepthood/issues/3885)**, split as the
   epic splits them.

   *Now:*
   1. Access log anchored outside the vault and on the owner's device:
      [Creek-Vault#2210](https://github.com/Geoffe-Ga/Creek-Vault/issues/2210)
      (the vault's content-free, separately hash-chained access log) and
      [#3886](https://github.com/Geoffe-Ga/adepthood/issues/3886) (an
      append-only copy here, shown to the owner, with a device-side check for
      rewritten history).
   2. Break-glass, consent first:
      [#3887](https://github.com/Geoffe-Ga/adepthood/issues/3887) and
      [Creek-Vault#2213](https://github.com/Geoffe-Ga/Creek-Vault/issues/2213)
      (a time-boxed, read-only grant; a recorded reason; the owner notified;
      every read under it logged).
   3. No standing access:
      [Creek-Vault#2212](https://github.com/Geoffe-Ga/Creek-Vault/issues/2212)
      (the control plane's Fly API calls pinned),
      [Creek-Vault#2214](https://github.com/Geoffe-Ga/Creek-Vault/issues/2214)
      (no standing human access to vault Machines, `needs-spec`) and
      [#3888](https://github.com/Geoffe-Ga/adepthood/issues/3888) (no standing
      database console, `needs-spec`).
   4. No plaintext in operator logs:
      [Creek-Vault#2211](https://github.com/Geoffe-Ga/Creek-Vault/issues/2211);
      Adepthood's side is B10
      ([#3064](https://github.com/Geoffe-Ga/adepthood/issues/3064)).
   5. Least privilege, reviewed:
      [#3889](https://github.com/Geoffe-Ga/adepthood/issues/3889) (no admin
      route returns journal or vault prose), with the role listing and
      quarterly review in #3888.
   6. Snapshots and deletion:
      [Creek-Vault#2215](https://github.com/Geoffe-Ga/Creek-Vault/issues/2215)
      (`needs-spec`), coordinated with B08
      ([#3063](https://github.com/Geoffe-Ga/adepthood/issues/3063)).
   7. Truthful wording:
      [#3890](https://github.com/Geoffe-Ga/adepthood/issues/3890), through the
      claim ledger (B01,
      [#3057](https://github.com/Geoffe-Ga/adepthood/issues/3057)).

   *Later (filed `needs-spec`, or listed in the epic only):*
   - Per-vault data keys wrapped by an external, audited key service
     ([Creek-Vault#2216](https://github.com/Geoffe-Ga/Creek-Vault/issues/2216)).
     The owner's 5a list names per-vault keys for data at rest; the epic
     schedules this form of them as later, and this amendment keeps the
     epic's split.
   - Reads that need the writer present (a device-signed proof per
     content-returning request). Not filed.
   - A quarterly transparency report. Not filed.
   - A two-person rule for break-glass. Not filed; until then the 24-hour
     delay and owner notification of #3887 stand in.
   - Confidential computing for the vault Machine. Not filed; it would
     reopen D05 for the vault.
4. **Phase (c), re-read.** Its "Withdraw Creek copies (B04)" (first
   paragraph of "Phase (c): migration and plaintext retirement" below) does not withdraw an activated managed vault's working copy,
   which decision 5 keeps. It follows that such an account cannot meet phase
   (c)'s exit test ("Creek reports a confirmed withdrawal") while its managed
   vault is active. How phase (c) labels such an account is not decided here.
5. **Phase (d), re-read** ([#3583](https://github.com/Geoffe-Ga/adepthood/issues/3583)).
   For an account with an activated managed vault, a feature moved "to the
   vault" runs over the vault's plaintext, under this exception, not under
   item 1's premise. The device path is unchanged. #3583's spec stays open.
6. **INTIMATE is unchanged.** A managed vault does not receive INTIMATE
   content, as ADR 0002 Decision 1, ADR 0007 Decision 6 and Creek-Vault ADR
   0014 say. This amendment adds no condition for lifting skip-only.

**The honest limit.** Epic #3885's own words stand after every safeguard
ships: a person with control of the platform account can still, in
principle, read a running vault. What the safeguards change is that such
access is no longer routine or invisible.

Nothing here is a public claim. Each claim waits for B24
([#3076](https://github.com/Geoffe-Ga/adepthood/issues/3076)).

## Amendment 2026-12-22: the voice pass relays the writer's key, as classification does

- **Decider:** Geoff (owner), on 2026-12-22, answering yes to open question 1
  of [#3816](https://github.com/Geoffe-Ga/adepthood/issues/3816): "Should
  voice relay the writer's stored key at 0.50, as classification does?"
- **Paired record:** Creek-Vault ADR-0015 is unchanged. Creek 0.50
  (Creek-Vault#2161) already accepts a relayed key on
  `POST /v1/voice-profiles` (`VOICE_REQUEST_KEY_SINCE_MINOR` in
  `creek-tools/creek_mcp/api/models.py`). Creek's custody is the same as for
  classification: it holds the key for one request and keeps nothing.
- **What it amends:** item 5 of the 2026-10-16 amendment and items 4 and 5 of
  the 2026-11-01 amendment, which name the classification pass as the only
  pipeline pass that spends the writer's key. That text is kept as decided and
  carries a pointer here.

**Why.** From contract 0.50 the voice pass is a model's judgment. Creek
deleted the keyword ranking it ran before, and a pass that no model can judge
fails with `inference_unavailable`. On a managed vault without a model of its
own, a voice pass that carries no key always fails. The owner rule of
2026-12-22 says that a feature without AI asks for an AI key and never stands
in for the model. The writer brought a key for the vault's own model work, and
the voice pass is that work.

**What changes.**

1. **The voice pass spends the key the way classification does.** The
   pipeline's voice submit (`POST /v1/voice-profiles`, declared at 0.50)
   carries the writer's key in Creek's `X-Creek-Provider` /
   `X-Creek-Provider-Key` headers, through the same relay
   (`services/creek_vault_relay.py`). The vault client still attaches the key
   only when the vault's handshake lists that vendor in
   `request_key_providers`.
2. **Which key.** It is the request's own key when the submit happens inside
   a request that relays one: a voice row pressed with the owner's agreement
   for that press (#3815), which is spent and not kept. Otherwise it is the
   account's stored copy, read at the moment of sending, for the run's own
   account only, as in item 5 of the 2026-11-01 amendment
   (`services/vault_classification_key.py::classification_submit_key`, whose
   `KEYED_STAGES` now names classification and voice). A voice pass is never
   run on a journal write. Its keyless continuation (`keyless_context`) is
   unchanged.
3. **No new storage.** The voice pass reads the same one encrypted row. A key
   is still kept only under the conditions of item 4 of the 2026-11-01
   amendment (a vendor the vault advertises, at-rest encryption configured),
   and a pressed row's key is never kept.
4. **Deletion is unchanged and now also covers voice.** A vendor's
   `request_key_rejected` on a voice job ends the run as `failed`, and it
   deletes the stored copy in the same transaction, exactly as it does for
   classification. A refused key is not spent again on either pass.
5. **Without a key the pass is not faked.** If no key is on file and the vault
   has no model, the voice job fails with `inference_unavailable`. "Your
   Corpus" then asks for a key, as it does for classification. Nothing stands
   in for the model.
6. **Linkers still spend no key.** Embeddings, eddies and threads, polling,
   and every other call carry none, until Creek advertises keyed links
   (Creek-Vault#2154).
7. **INTIMATE is unchanged.** The voice pass reads only what the vault holds,
   and a managed vault holds no INTIMATE content (item 8 of the 2026-11-01
   amendment).

**The honest limit.** It is the same as the 2026-11-01 amendment's. The
operator can decrypt the stored copy, and that copy now pays for one more of
the vault's passes. The writing the voice pass reads leaves the vault for the
writer's provider, as classification's does, and that is labelled where the
writer gives the key.

**Tests.** `backend/tests/test_creek_contract_0_50_voice_profiles.py` pins
that the voice submit carries the relayed key only to a vault that advertises
its vendor. `backend/tests/test_vault_pipeline_voice_stage.py` pins that a
background voice pass relays the stored key while the linkers carry none, that
a pass with no key on file goes keyless, that a refused key is final and
deleted, and that a pressed voice row spends the press's key without keeping
it.

## Threat actors

Each cell says whether the actor can recover **stored** journal prose under
the option once that option's gates have passed. An actor who controls the
code the person runs can capture the user-held key, so for that actor stored
history and future content stand or fall together.

| Actor | status_quo | A | B | C | D | E | BD (selected) |
|---|---|---|---|---|---|---|---|
| Database thief (no env keys) | blocked | blocked | blocked | blocked | blocked | blocked | blocked |
| Backup holder (with env keys) | reads | reads | blocked | blocked | blocked | reads | blocked |
| Privileged operator | reads | reads | blocked on native while the signed build is honest; on web, reads through a served bundle until signed builds ship | blocked\* | same as B | reads | blocked on native while the signed build is honest; **on web, reads all stored history through a served bundle until signed builds ship** (enforced CSP plus SRI does not stop this); sees inputs to a managed runtime we run while they run (labelled on each use); for a vendor-attested runtime verified under Creek-Vault ADR-0016 Decision 3, excluded from the enclave by hardware under the vendor's attestation chain (vendor-asserted under the waived condition (f)), but still chooses the vendor, holds the pin and sees the vendor's request metadata |
| Hosting provider (Fly, DB host) | reads | reads | blocked | blocked\* | blocked | reads | blocked for storage; same runtime caveat for a managed runtime we run; for a vendor-attested runtime, Fly carries ciphertext only, inside the attestation-bound channel of Creek-Vault ADR-0016 Decision 3 item 1 (vendor-asserted under the waived condition (f)) |
| Inference vendor (vendor-attested runtime only) | n/a | n/a | n/a | n/a | n/a | n/a | excluded from the enclave only while Creek-Vault ADR-0016 Decision 3.3 condition (f) holds, which that record has not verified and which the owner waived on 2026-10-21, so the exclusion is vendor-asserted; keeps request metadata under condition (g) |
| Malicious or compelled client update | reads | reads | reads all stored history (captured key); harder on signed native | reads on web | reads all stored history (captured key); harder on signed native | reads | reads all stored history once the key is captured: on web until signed or pinned builds ship, on native through a malicious signed build |
| XSS in the web client | reads | reads | reads open sessions | reads open sessions | reads open sessions | reads | reads open sessions; CSP enforcement narrows it |
| Compromised device | reads | reads | reads | reads | reads | reads | reads |
| Our server relaying a BYOK call | reads (relays today) | reads | blocked once BYOK is client-direct | blocked once BYOK is client-direct | blocked once BYOK is client-direct | reads | **reads today** (server-proxied BYOK, a known gap); blocked once phase (a) makes BYOK client-direct |
| Subpoena to the operator (stored data) | reads | reads | ciphertext only | ciphertext only | nothing | reads | ciphertext and metadata only |
| Malicious support request | reads | reads | cannot help | cannot help | cannot help | reads | cannot help (no escrow); D03 governs what support may do |

\* only under C's hardware threat model, once D05 has been proven.

## Options

### Option status_quo

*HEAD when this record was decided (2026-10-07): the pre-phase-(a) baseline.*

- **Boundary:** The Adepthood server process, its database and backups, Creek on ordinary Fly, and every configured model vendor all see plaintext; provider-managed custody is not operator-blind. (`repo:backend/src/services/journal_encryption.py::KEYS_ENV_VAR`)
- **Key custody:** Server env var JOURNAL_ENCRYPTION_KEYS holds every key; EncryptedString decrypts on every ORM read. No per-person key exists. (`repo:backend/tests/test_custody_decision_record.py::test_custody_codec_has_no_per_principal_key`)
- **Recovery:** Operator restores from backup with the env keys; password reset restores full access. (`repo:backend/src/services/journal_encryption.py::KEYS_ENV_VAR`)
- **Metadata leakage:** Everything: content, sizes, timestamps, counts, tiers, ids, network metadata. (`repo:backend/tests/test_column_classification.py::_PLAINTEXT_COLUMNS`)
- **Inference location:** Pre-phase-(a) baseline: server-side cloud calls paid by the app's own LLM_API_KEY unless the person supplies a key; Creek reflection when a vault is bound. Phase (a)'s first slice (#3067) removed the app-key payer. (`repo:backend/src/services/botmason.py::resolve_chat_api_key`)
- **Supported platforms:** Web only ships; native is configured but unshipped. (`repo:DEPLOYMENT.md`)
- **Client delivery and update trust:** Operator-served web bundle with an enforced CSP and SRI; a modified bundle is undetectable to the person, because both are served by us. (`repo:frontend/nginx.conf`)
- **Primary-copy and derivative removal:** Nothing removed: 23 EncryptedString columns across 11 tables, DERIVED_FROM_PROSE plaintext, backups, Creek copies and vendor copies all persist under operator control. (`repo:backend/src/services/encryption_inventory.py::encrypted_columns`)
- **Threat actors:** Defends a database or backup thief only while the env keys stay separate; nothing against operator, host, compelled update, subpoena or support pressure. (`repo:backend/tests/test_journal_text_at_rest.py::test_every_encrypted_column_stores_ciphertext`)
- **Budget (USD per active account-month):** **unknown; owner input required.**
- **Staffing:** **unknown; owner input required.**
- **Reopen triggers:** Not a selectable end state; the owner's premise rules it out. (`owner:2026-10-07#B12-premise`)

### Option A

*Operator-trusted encrypted service, truthfully disclosed.*

- **Boundary:** Same as HEAD, with copy that says the operator can read; provider-managed custody is not operator-blind. (`repo:docs/adr/0007-demand-provisioned-confidential-vaults.md`)
- **Key custody:** Server-held env keys, least privilege and audit; operator trust remains. (`repo:backend/src/services/journal_encryption.py::KEYS_ENV_VAR`)
- **Recovery:** Operator-assisted restore and ordinary password reset. (`repo:backend/src/services/journal_encryption.py::KEYS_ENV_VAR`)
- **Metadata leakage:** Content and all metadata are visible to the operator. (`repo:backend/tests/test_column_classification.py::_PLAINTEXT_COLUMNS`)
- **Inference location:** Server-side, under an explicit destination policy. (`repo:backend/src/services/botmason.py::resolve_chat_api_key`)
- **Supported platforms:** Web and any future native client equally. (`repo:DEPLOYMENT.md`)
- **Client delivery and update trust:** Not a decision input: the operator can already read stored data. (`repo:frontend/nginx.conf`)
- **Primary-copy and derivative removal:** None required; cleanup and honest copy only. (`repo:backend/src/services/encryption_inventory.py::encrypted_columns`)
- **Threat actors:** DB thief and backup holder only; privileged operator, host and subpoena all succeed. (`repo:backend/tests/test_journal_text_at_rest.py::test_every_encrypted_column_stores_ciphertext`)
- **Budget (USD per active account-month):** **unknown; owner input required.**
- **Staffing:** **unknown; owner input required.**
- **Reopen triggers:** Rejected by the owner on 2026-10-07: it contradicts the decided premise that the operator cannot read journal entries. (`owner:2026-10-07#B12-premise`)

### Option B

*User-held keys with client-side encryption.*

- **Boundary:** Under this option's target, stored prose would be ciphertext the server cannot decrypt; the person's devices hold plaintext. (`issue:#3067`)
- **Key custody:** Keys generated on the person's device; no operator escrow; AEAD bound to owner, object and version. (`issue:#3067`)
- **Recovery:** **unknown; owner input required.** See D03 below.
- **Metadata leakage:** Sizes, timestamps, counts, object ids, tier labels and network metadata remain visible. (`repo:backend/tests/test_column_classification.py::_PLAINTEXT_COLUMNS`)
- **Inference location:** None on the server; any AI needs a separate location (D, a vault, or BYOK). (`repo:backend/src/services/botmason.py::resolve_chat_api_key`)
- **Supported platforms:** Native and web; web depends on trusting the served bundle. (`repo:DEPLOYMENT.md`)
- **Client delivery and update trust:** Native: store-signed builds. Web: operator-served code can exfiltrate keys unless signed or pinned delivery is built. (`repo:frontend/nginx.conf`)
- **Primary-copy and derivative removal:** Every server-readable copy must be re-encrypted client-side or deleted, including derived plaintext and backups. (`repo:backend/src/services/encryption_inventory.py::encrypted_columns`)
- **Threat actors:** Defeats DB thief, backup holder, host and stored-data subpoena. A malicious or compelled update (on web, any served bundle) captures the key and reads all stored history; a compromised device also succeeds. (`repo:backend/tests/test_journal_text_at_rest.py::test_every_encrypted_column_stores_ciphertext`)
- **Budget (USD per active account-month):** **unknown; owner input required.**
- **Staffing:** **unknown; owner input required.**
- **Reopen triggers:** Selected as half of BD; reopen if a key-non-possession prototype fails. (`owner:2026-10-07#B12-premise`)

### Option C

*Attested confidential storage and inference.*

- **Boundary:** Hardware-isolated runtime; the operator is excluded only if attestation and key release are proven on real hardware. (`creek-vault:creek-tools/docs/architecture/ADR/0006-enclave-attestation-trust-model.md`)
- **Key custody:** User-authorized key release into a measured enclave; no operator-reusable unlock material. (`creek-vault:creek-tools/docs/architecture/ADR/0005-confidential-volume-key-no-escrow.md`)
- **Recovery:** **unknown; owner input required.** See D03 below.
- **Metadata leakage:** Runtime metadata, sizes and timing remain visible to the host. (`creek-vault:creek-tools/docs/architecture/ADR/0014-provider-managed-custody-for-ordinary-fly.md`)
- **Inference location:** Remote, inside the attested enclave. (`creek-vault:creek-tools/docs/architecture/ADR/0006-enclave-attestation-trust-model.md`)
- **Supported platforms:** Any client that can verify attestation. (`issue:#3068`)
- **Client delivery and update trust:** Measured image plus verifier governance; client trust problem from B persists. (`creek-vault:creek-tools/docs/architecture/ADR/0006-enclave-attestation-trust-model.md`)
- **Primary-copy and derivative removal:** Same removal burden as B, plus the attestation chain. (`repo:backend/src/services/encryption_inventory.py::encrypted_columns`)
- **Threat actors:** Defeats host and operator under the hardware threat model; vendor flaws and compelled updates remain. (`creek-vault:creek-tools/docs/architecture/ADR/0006-enclave-attestation-trust-model.md`)
- **Budget (USD per active account-month):** **unknown; owner input required.**
- **Staffing:** **unknown; owner input required.**
- **Reopen triggers:** Reopen if confidential compute becomes a cheap way to reach an operator-blind target for the runtime we control. (`issue:#3068`)

### Option D

*Device-local storage and inference.*

- **Boundary:** Content never leaves the device when sync is off; with B it syncs as ciphertext. (`issue:#3067`)
- **Key custody:** OS keystore and a local encrypted database. (`repo:frontend/src/storage/secureStringStore.ts`)
- **Recovery:** **unknown; owner input required.** See D03 below.
- **Metadata leakage:** None to the server when unsynced; B's metadata when synced. (`issue:#3067`)
- **Inference location:** On the device, on capability-verified hardware only. (`issue:#1850`)
- **Supported platforms:** Capable native devices; web limited by browser runtime and storage. (`repo:frontend/eas.json`)
- **Client delivery and update trust:** Signed native builds; web has the same served-code problem as B. (`repo:frontend/nginx.conf`)
- **Primary-copy and derivative removal:** Does not by itself remove existing server copies; needs B's migration. (`repo:backend/src/services/encryption_inventory.py::encrypted_columns`)
- **Threat actors:** Defeats every remote passive actor for unsent content; a compromised device, and a malicious update that captures the key (and with it any synced history), still succeed. (`issue:#3067`)
- **Budget (USD per active account-month):** **unknown; owner input required.**
- **Staffing:** **unknown; owner input required.**
- **Reopen triggers:** Selected as half of BD; reopen if B09 finds no supported-device configuration. (`issue:#1850`)

### Option E

*Per-account managed vault with local inference, no operator blindness.*

- **Boundary:** Per-account Fly vault and the Adepthood server both see plaintext; provider-managed custody is not operator-blind. (`creek-vault:creek-tools/docs/architecture/ADR/0014-provider-managed-custody-for-ordinary-fly.md`)
- **Key custody:** Provider-managed keys; Fly supplies the unlock capability. (`creek-vault:creek-tools/docs/architecture/ADR/0014-provider-managed-custody-for-ordinary-fly.md`)
- **Recovery:** Provider backup and restore; no user-held guarantee. (`creek-vault:creek-tools/docs/architecture/ADR/0014-provider-managed-custody-for-ordinary-fly.md`)
- **Metadata leakage:** Content and metadata are visible to host and operator. (`creek-vault:creek-tools/docs/architecture/ADR/0014-provider-managed-custody-for-ordinary-fly.md`)
- **Inference location:** Vault-local model on ordinary Fly. (`issue:#1849`)
- **Supported platforms:** Any client. (`repo:docs/adr/0007-demand-provisioned-confidential-vaults.md`)
- **Client delivery and update trust:** Not a decision input: the operator can already read stored data. (`creek-vault:creek-tools/docs/architecture/ADR/0014-provider-managed-custody-for-ordinary-fly.md`)
- **Primary-copy and derivative removal:** Adds a copy; the Adepthood primary copy remains. (`repo:backend/src/services/creek_vault_withdraw.py`)
- **Threat actors:** Defeats external AI vendors only; operator, host and subpoena succeed. (`creek-vault:creek-tools/docs/architecture/ADR/0014-provider-managed-custody-for-ordinary-fly.md`)
- **Budget (USD per active account-month):** **unknown; owner input required.**
- **Staffing:** **unknown; owner input required.**
- **Reopen triggers:** Rejected as a custody model; its vault-local inference survives inside BD for consented, non-retained processing. (`owner:2026-10-07#B12-premise`)

### Option BD

*Selected: user-held keys plus device-side and vault-local inference, BYOK cloud as explicit opt-in.*

- **Boundary:** Under the target, stored journal content and its prose derivatives will be ciphertext the operator cannot decrypt. Under the target, plaintext will exist only on the person's devices, in a vault they choose for inference, in the managed no-retention runtime while a labelled request runs there (not operator-blind while it runs), inside the enclave of a vendor-attested runtime verified under Creek-Vault ADR-0016 Decision 3 while a labelled request runs there, and at a cloud vendor under their own key sent from the device; until phase (a), BYOK is relayed through our server. Amended 2026-10-16 (#3437): with a managed vault, the writer's key and writing are relayed through our server to their vault per request, and the vault sends them to the writer's vendor, labelled on each use. (`owner:2026-10-07#B12-premise`)
- **Key custody:** User-held keys generated on the person's device; no operator escrow; the server stores ciphertext and public parameters only. (`owner:2026-10-07#B12-premise`)
- **Recovery:** A recovery phrase the person writes down plus their passphrase; either unlocks the data key. Losing both means the data is gone, agreed up front at enrolment. Pairing, revocation and the rest of D03 stay open. (`owner:2026-10-07#followup-recovery`)
- **Metadata leakage:** Sizes, timestamps, counts, object ids, tier labels, credit receipts and network metadata stay visible to the operator; content does not. (`repo:backend/tests/test_column_classification.py::_PLAINTEXT_COLUMNS`)
- **Inference location:** Device first; then the person's vault-local model, a managed no-retention runtime we run, or a vendor-attested runtime verified under Creek-Vault ADR-0016 Decision 3 (all paid by credits and labelled on each use; the first two are not operator-blind while they run, and the third is held to the operator-blind target, which is not met until B24 certifies it); cloud only with the person's own key, called from the device straight to the vendor. Today BYOK is server-proxied, a known gap until phase (a). (`owner:2026-10-07#B12-cloud-byok`)
- **Supported platforms:** Web first, native later. Native apps carry the strongest guarantee; on web the guarantee rests on trusting the code we serve. Web accounts may not enrol until enforced CSP plus SRI is live; signed builds come later. (`owner:2026-10-07#B12-web`)
- **Client delivery and update trust:** Native: store-signed builds (later). Web: enforced CSP plus SRI now (live since phase (b)'s first slice), signed builds later; CSP plus SRI cannot stop us serving a different bundle. (`repo:frontend/nginx.conf`)
- **Primary-copy and derivative removal:** The 17 in-scope EncryptedString columns of journal_scope_proposal (of the 25; feedback and the two vault credentials stay out), DERIVED_FROM_PROSE plaintext, completion detection output, Creek copies, vendor copies and backups are re-encrypted client-side, withdrawn or expired before an account is labelled protected. (`repo:backend/src/services/encryption_inventory.py::encrypted_columns`)
- **Threat actors:** Defeats DB thief, backup holder, host-storage access and stored-data subpoena. Defeats the privileged operator only on native while the signed build is honest; on web the operator can capture the key through a served bundle and read all stored history until signed builds ship. A compromised device remains; inference in a managed runtime we run is not operator-blind while it runs (labelled on each use); a vendor-attested runtime verified under Creek-Vault ADR-0016 Decision 3 excludes the host and the operator from its enclave by hardware, on the vendor's attestation chain, but only while Decision 3.3 condition (f) holds, which the owner waived on 2026-10-21 and which is therefore vendor-asserted rather than verified, and the vendor keeps request metadata under condition (g); until phase (a) our server relays BYOK calls and sees their plaintext; with a managed vault it relays the key and the writing to the vault per request (amendment 2026-10-16, #3437), and neither is operator-blind while that request runs. (`repo:backend/src/services/botmason.py::resolve_chat_api_key`)
- **Budget (USD per active account-month):** **unknown; owner input required.**
- **Staffing:** **unknown; owner input required.**
- **Reopen triggers:** Key-non-possession prototype fails; no web anchor is buildable; D03 user testing shows unacceptable loss; B09 finds no supported non-cloud configuration. (`owner:2026-10-07#B12-premise`)
## Per-platform claim scoping

What may be said, after B13's gates **and** B24's certification. Nothing in
this table is claimable today.

There is no stored-versus-future split for the operator or the update
channel. Under BD one user-held key opens every stored envelope. A build that
captures that key can therefore decrypt the person's **whole stored history**
as well as anything written afterwards. The split that does hold is between
**passive** attackers (who only ever hold stored bytes) and **active**
attackers (who control the code the person runs).

| Platform | Passive: DB, backup or host-storage thief | Active: operator or update channel (stored history and future content alike) | Inference | What the claim rests on |
|---|---|---|---|---|
| Native iOS and Android (store-signed; later, after web) | Ciphertext only | Protected **only while the signed build is honest**. A malicious or compelled signed build could capture the key and decrypt stored history and future content alike | Device-first; vault or credits runtime only with consent; cloud only with BYOK, device to vendor | OS keystore, store signing, and reproducible-build evidence once it exists |
| Web (served by us) | Ciphertext only | **Rests on trusting the code we serve**, for stored history and future content alike. A malicious or compelled bundle could capture the key at the next load and decrypt everything stored. This stays true until signed builds ship: enforced CSP plus SRI narrows injected script but cannot stop us serving a different bundle. Web accounts may not enrol before CSP plus SRI is live | Same routing as native, with browser runtime limits | Enforced CSP plus SRI now; signed builds later (owner decision, items 6-7) |
| Person's own vault (self-hosted) | Theirs to protect | Theirs to protect | Vault-local model | The person's own machine |
| Managed vault on ordinary Fly | Ciphertext only for journal content, once B13 phases (b) and (c) land for the account | The same per-client caveat as the platform the person enrols from | Vault-local inference, and any managed runtime we run, sees plaintext while it runs; that is not operator-blind, and each use is labelled (Decision item 4). A vendor-attested runtime verified under Creek-Vault ADR-0016 Decision 3 is held to the operator-blind target for the inference leg instead, with the waivers named in "Confidential compute (D05)" below; the target is not met until B24 certifies it, and each use is labelled the same way | Creek's runtime plus Fly; provider-managed custody is not operator-blind for anything still stored in plaintext |

No platform may advertise "end-to-end" or "operator-blind" until B24
certifies that claim for that platform.

## Client delivery and update trust

- **Web today:** the operator serves the bundle on every page load.
  `frontend/nginx.conf` sends an enforced `Content-Security-Policy` at every
  location that sets headers, with `script-src 'self'` and no `'unsafe-inline'`
  or `'unsafe-eval'` for scripts. `connect-src` is narrowed to the build's API
  origin, its Sentry origin when one is configured, and the two BYOK vendors.
  Styles keep `'unsafe-inline'`, an accepted risk, because react-native-web
  injects them at runtime. `frontend/web-hardening/sri.js` stamps every script and
  stylesheet in the built `index.html` with a `sha384` integrity hash, and the
  build fails if any is missing or wrong. Both are served by us. Nothing
  out-of-band lets a person check the code they ran. Under BD this is the
  weakest link: a served bundle can capture the key and so read stored
  history as well as future content. That is why the web claim is scoped.
- **Decided (Decision items 6-7):** enforce the CSP, with `script-src
  'self'`, and add Subresource Integrity now. Web accounts may not enrol
  until both are live. Signed builds come later. The mechanism for that
  later step (a signed release manifest verified by a pinned service worker
  or extension, or reproducible builds with a public transparency log) is
  not chosen yet. CSP and SRI are served by us, so they do not protect
  against us; only the signed-build step addresses the operator.
- **Native:** store-signed builds from `frontend/eas.json` profiles are not
  shipped today. The owner decided web first and native later (Decision
  item 8). Shipping native needs store and signing accounts, which means
  spend.
- **The BYOK key on web:** `secureStringStore.ts` falls back to localStorage,
  so script compromise can read a person's provider key today. Decided
  (Decision item 13): once an account enrols, the provider key is kept
  encrypted under the user-held key.

## Primary-copy and derivative removal

Every server-readable store that must reach "ciphertext under a user-held
key, withdrawn, or expired" before an account may be labelled protected:

1. **The 25 `EncryptedString` columns.** These are held by B02's inventory
   (`encrypted_columns()`) and pinned by
   `test_every_encrypted_column_stores_ciphertext`. The default proposal,
   per the owner's scope split (Decision item 9), puts 15 in scope:
   - **Journal content, in scope:** `journalentry.*`, `marginalia.*`,
     `promotedquote.anchor_text`, `corpusfragment.content`,
     `corpusfragment.embedding`, `completionsuggestion.*`,
     `promptresponse.response`, `practicesession.insight` and
     `practicesession.reflection`.
   - **Out of scope:** `feedbacknote.body` and `feedbackreport.*`,
     which are written *to* the operator to be read, and
     `uservaultconfig.api_key` and `vaultclassificationkey.api_key`,
     credentials the server must present on the person's behalf (the second
     only for an un-enrolled account; see the 2026-11-01 amendment), and
     `vaultoperatorgrantnote.note`, an operator's note written *to* the person
     on a request to read their vault (#3887).
2. **`DERIVED_FROM_PROSE` plaintext** (`_PLAINTEXT_COLUMNS` in
   `backend/tests/test_column_classification.py`). The members are
   `corpusfragment.frequency_weights`, `corpusfragment.tier`,
   `journalentry.classification`, `journalentry.reflection_scope_key` and
   `journalentry.tag`. For a protected account these are recomputed on the
   device or in the vault, dropped, or kept only where the owner decides they
   may stay readable (B02 owner decision: disclose, do not encrypt, the
   frequency weights). The corpus embedding and the entry's vault tags were
   in this group until #3263 encrypted them; they are now among item 1's
   columns.
3. **Completion detection output.** `completionsuggestion.completed_units` and
   `completionsuggestion.completed_on` are non-textual values derived from
   prose by detection. They follow the same rule as item 2.
4. **Backups and snapshots.** B08 ([#3063](https://github.com/Geoffe-Ga/adepthood/issues/3063))
   owns the store inventory and retention values. Its store inventory has
   not landed on this branch, so the list of non-database stores is still to
   be consumed from B08 when it merges. Backup expiry deadlines are part of
   open question MIGRATION-RETIREMENT.
5. **Creek copies.** These are withdrawn through B04's destination-bound
   machinery (`services/creek_vault_withdraw.py`, voice-draft retraction),
   which has landed. Creek-side deletion has to be idempotent and purge
   derived copies ([Creek-Vault#1854](https://github.com/Geoffe-Ga/Creek-Vault/issues/1854)).
6. **Vendor copies.** These are whatever already reached a model vendor,
   listed per recipient in `backend/src/privacy/recipients.py` (B11,
   [#3065](https://github.com/Geoffe-Ga/adepthood/issues/3065)). They cannot
   be recalled. They expire under each vendor's retention terms, which stay
   `UNVERIFIED` until the owner supplies receipts.
7. **Logs and telemetry.** These hold no content by design. B10
   ([#3064](https://github.com/Geoffe-Ga/adepthood/issues/3064)) owns the
   proof.

## Migration of existing server-readable data

The source inventories are B02 for encrypted columns and B08 for other
stores. This record consumes them and does not rebuild them.

- **Plaintext history.** Every existing row is ciphertext under
  `JOURNAL_ENCRYPTION_KEYS`, and that is server-readable. Enrolment runs on
  an authenticated device, which does the following:
  1. Downloads the rows, decrypted by the server one final time.
  2. Re-encrypts them under the person's key.
  3. Uploads the envelopes.
  4. Proves a round trip, using counts and AEAD verification and never
     content.

  The server then deletes the server-key ciphertext. The person can abort
  before the deletion. After it, the only path back is their own key.
- **Derived copies.** Corpus fragments, embeddings, weights, completion
  suggestions, marginalia and promoted quotes follow the same pass, or are
  dropped and recomputed client-side in phase (d).
- **Creek copies.** Each is withdrawn with a destination-bound receipt (B04).
  The account shows "withdrawal unconfirmed" until the receipt arrives
  (owner decision on B04 esc6, [#3095](https://github.com/Geoffe-Ga/adepthood/issues/3095)).
- **Backups.** Legacy backups expire on B08's schedule. The protected label
  either waits for that expiry or names the date it completes. Which of the
  two is part of open question MIGRATION-RETIREMENT.
- **No plaintext dual-write after enrolment.** From the moment an account
  enrols, every write for it is ciphertext, including autosave.
- **The irreversible part.** Key destruction and legacy deletion cannot be
  undone. Content the old system once saw cannot be "unseen", and no
  retroactive claim is made about it.

## BotMason credits

- **Before phase (a):** `resolve_chat_api_key` fell back to the server's
  `LLM_API_KEY`, so a credit-funded message reached a cloud vendor on the
  app's account. Phase (a)'s first slice (#3067) removed that fallback: a
  request without the person's own key is refused `llm_key_required` unless
  their vault answers it. Credits pay only when the caller's vault answers; whether the vault itself uses a cloud model is the vault's boundary (`CREEK_DOWNSTREAM_MODEL`, under the Creek deployment's `CREEK_CLOUD_CONSENT`), and is not yet verified per receipt. That is the known gap recorded under
  Decision item 4.
- **Decided:** credits fund **non-cloud** inference only. That means the
  person's vault-local model (B05), a managed no-retention runtime we run, or
  a vendor-attested runtime verified under Creek-Vault ADR-0016 Decision 3, which
  Decision item 3's decided exception of 2026-10-20 takes out of the cloud
  definition. A
  BYOK call pays its own vendor and debits no credits. With neither credits
  routed to a non-cloud runtime nor BYOK, the request is **refused**, with no
  fallback to the app's cloud key. This composes with
  [#3096](https://github.com/Geoffe-Ga/adepthood/issues/3096) (B07: refuse
  without credits or BYOK) and with B07's inference provenance, so every
  receipt names who paid and where the call ran.
- **Honest limit (owner decision, Decision item 4).** A managed runtime we
  run sees plaintext while it runs and stores none of it. The same holds for a
  vault-local model on an ordinary-Fly vault. Neither is operator-blind
  during processing. Each use is labelled clearly, for example "processed on
  Adepthood's private server, not stored". The label is a phase (a)
  requirement.
- **Honest limit for the vendor-attested runtime (Decision item 4, decided
  2026-10-20).** Plaintext exists in the vault process and inside the
  vendor's enclave, and under Creek-Vault ADR-0016 Decision 3 item 1 it crosses no
  network in the clear. That leg is held to the operator-blind target, with
  the waivers of "Confidential compute (D05)" below, and the target is
  not met until B24 certifies it. Each use is labelled clearly, for example
  "processed in an attested private enclave run by `<vendor>`, not stored".
- **Feature loss, said plainly (Decision item 12).** Until the managed
  runtime or B05's local model is live, a person without BYOK has no
  credit-funded inference. Phase (a) ships anyway, and people are told so in
  plain words.

## Recovery, reset and pairing (D03): decided parts and open owner questions

**Decided** (`owner:2026-10-07#followup-recovery`, Decision item 11):

- **Recovery factors.** A recovery phrase that the person writes down, plus
  their passphrase. Either one unlocks the data key.
- **Double loss.** Losing both means the data is gone. The person agrees to
  that up front, at enrolment.
- **Reset.** Account and password reset cannot recover the data key. This
  follows from no escrow.
- **Lost device.** The recovery phrase or the passphrase restores access on
  a new device.

Format, wording and how often the phrase is shown are implementation detail
for B13. They need the cryptography review and user testing.

**Still open (D03):**

1. **Pairing.** How a new device joins (out-of-band code, QR code, a
   recovery factor), and how a wrong-account sync is refused.
2. **Revocation.** What a revoked device loses, and whether key rotation
   re-wraps everything.
3. **Death or incapacity.** Whether there is any delegated access, and if
   so, with which user-held mechanism.
4. **Malicious support requests.** What support may and must not do when
   someone claims to be the account holder.
5. **Shared devices and offline export.** Local key lifetime, and how a
   person exports a decrypted copy.

## Confidential compute (D05)

D05 is not pursued. C is rejected for now (see below). It reopens only if
the owner sets an operator-blind target for the managed runtime's processing.
Decision item 4 says that processing is not operator-blind today. In that case D05's conditions apply in full: real hardware,
a vendor attestation chain, nonce freshness, user-authorized key release,
and a hostile-host lab. Creek-Vault ADR 0006's operator-provisioned trust
root is not evidence.

**The paragraph above is the decision as taken on 2026-10-07 and is kept as
written.** Its reopen condition has since been met for one leg, and for one
leg only. For **stored content**, and for a managed no-retention runtime we
run, nothing below changes it: D05 stays unpursued, C stays rejected, and
those five conditions apply in full. For the **inference leg**, the next
paragraph records what the owner decided.

**Reopened for the inference leg only, 2026-10-20
(`owner:2026-10-20#attested-inference-pool`), with the vendor and the waivers
settled on 2026-10-21 (`owner:2026-10-21#attested-vendor-and-waivers`).**
Answering Yes to Creek-Vault ADR-0016 Decision 0 Q1 sets the operator-blind
target for the inference leg, which is D05's own reopen condition, so D05 is
reopened for that leg and for nothing else. Stored content, key custody and
recovery are untouched by this: they stay under Decision items 1, 2 and 11.
The conditions that apply to the
reopened leg are Creek-Vault ADR-0016 Decision 3.3's substitute set, not D05's
original five, because D05's were written for a runtime we control:

- **(a) real hardware:** kept.
- **(b) a vendor attestation chain:** kept, and because it is not an
  operator-held key, Creek-Vault ADR 0006's trust-root caveat does not apply to it.
- **(c) nonce freshness: WAIVED.** It is unmet as stated. The substitute the
  owner named is **the vendor's binding of the attested measurement to the
  live session key**, which the Creek build issue verifies against the
  vendor's design and Creek-Vault ADR-0016 T18 exercises. The substitute is
  load-bearing rather than colour: it is the whole reason the waiver is
  defensible, so any artifact citing the waiver cites the substitute
  alongside it.
- **(d) user-authorized key release:** not applicable. No key is released:
  the vault sends plaintext it already holds under Creek-Vault ADR 0014.
- **(e) a hostile-host lab: WAIVED.** It cannot be run on hardware we do not
  own. The substitute the owner named is **T18's negative tests**: the vendor
  negative tests of Creek-Vault ADR-0016 T18, each of which must refuse with
  nothing sent. It is load-bearing on the same terms as (c)'s substitute, and
  is cited wherever the waiver is.
- **(f) reproducible builds: WAIVED.** Added for a vendor, and the condition
  the exclusion of the vendor rests on: the attested image is open-source and
  reproducibly built, and the pinned measurement is rebuilt from source before
  each re-pin. Creek-Vault ADR-0016 records it as unverified for either
  candidate vendor, and on 2026-10-21 the owner waived it rather than hold the
  decision for evidence about another party's build pipeline: vendor-asserted
  evidence is accepted in place of independent verification. This waiver
  differs in kind from (c) and (e), which O5 cannot meet by construction,
  and the difference is recorded rather than smoothed over. Every artifact
  that depends on (f) therefore says **vendor-asserted** wherever it would
  otherwise imply verification, because a waiver of independent verification
  is not a claim that verification happened. The waiver is granted for
  Privatemode and travels to no other vendor.
- **(g) retention terms and rate limits:** reviewed under B11. Vendor request
  metadata is disclosed, not withheld.
- **(h) jurisdiction:** chosen explicitly on 2026-10-21, and the reason the
  vendor is the one it is. Privatemode is operated by Edgeless Systems GmbH
  from Bochum, Germany, so the enclave and the party running it sit in the EU;
  Tinfoil, Inc. of San Francisco, California was the alternative and was not
  chosen. Privatemode's Python path is a proxy container, so the vault runs it
  as a loopback sidecar in each vault image with one pinned egress
  destination, and the attestation is verified inside the vendor's client code
  rather than ours.

Three conditions are waived and no others: (c) and (e), which O5 cannot meet
by construction, and (f), whose evidence is the vendor's own. Each waiver is
the owner's, recorded here beside its substitute so it cannot be read back out
of the record as a condition met; a waiver recorded without its substitute is
a blank cheque, which is why every artifact citing one cites the other. All
three are a reason the operator-blind target stays uncertified: no public
claim follows until B24 certifies it. A vendor with no per-key caps
(Creek-Vault ADR-0016 Decision 3 item 4) fails selection rather than earning a
fourth waiver, as does a vendor whose assertion of (f) is refuted rather than
merely unverified; whether the chosen vendor has such caps is the
to-be-confirmed item recorded under Decision item 3.

Decision 5 of Creek-Vault ADR-0016 sits outside all of this, exactly as
decided: INTIMATE content never reaches the pool, by any route, including the
`default` rescue path. Nothing waived here touches it, and the vault refuses
an INTIMATE fragment before any byte leaves its process.

## Budget and staffing

**Owner decision, 2026-10-14 (#3260): no paid runtime and no paid reviews,
for now.** That is a constraint, not a figure: no dollar amount or staffing
level is recorded for any option or phase. The scorecard's money cells are `{"status": "unknown",
"owner_input_required": true}`, and the guard refuses any value that does not
come from the owner. Fly list prices from the issue are planning inputs,
not a budget.

**Noted 2026-10-21 (`owner:2026-10-21#attested-vendor-and-waivers`).** The
runtime admitted by Decision item 3's exception is a **metered, per-token
vendor service** (Creek-Vault ADR-0016 Decision 3.6), which sits against the
2026-10-14 answer above rather than inside it. The owner's own reading
governs: a bounded pilot budget is authorized on the Creek side
([Creek-Vault#1899](https://github.com/Geoffe-Ga/Creek-Vault/issues/1899)),
and no figure is recorded here, because none has been given to this record,
and the money cells stay unknown. Agent work provisions nothing and spends
nothing under this amendment; the first vendor key is a human action.

## Reviewers

**Owner decision, 2026-10-14 (#3260): rely on adversarial AI reviews plus the
owner's own review.** No outside reviewer, firm or audit is being hired. The
owner's note: *"I don't have the money for that at the moment, though I may
aspire to it in the future."* No public copy may say that an independent,
external or outside party has checked or will check this design.

**This does not meet this record's independent-review gate.** AI reviews and
the owner's review are not independent of the people who built the system. So
the four reviews below stay owed, none has been consulted, and every phase gate
that names one stays unmet. In particular the stronger claim, that Adepthood
cannot read your journal, is not yet certified and stays uncertified under B24
([#3076](https://github.com/Geoffe-Ga/adepthood/issues/3076)) until an
independent review actually happens. The four owed reviews, each before a named
phase (scorecard `reviewers`):

- an independent cryptography and client-protocol reviewer, before phase
  (b) enrols any real account;
- an independent application-security reviewer for the hostile-admin test,
  before phase (c) retires the server-held keys;
- a privacy and vendor-terms reviewer, with B01 and B11, before phase (a)
  changes any user-facing promise;
- a Creek maintainer, before phase (d) moves a feature into the vault.

## Amendment 2026-10-27: reviewer gates waived by owner

- **Decider:** Geoff (owner decision `owner:2026-10-27#reviewer-gates-waived`,
  release decision R5-1, recorded in
  [`prompts/claude-comms/2026-10-27-release-decisions.md`](../../prompts/claude-comms/2026-10-27-release-decisions.md)).
  The "Reviewers" text above is kept as decided on 2026-10-14.

**The decision.** The owner waives the four independent-review gates listed
above as phase gates. Phases (b)-(d) may proceed on adversarial AI review plus
owner review, the same reviews the 2026-10-14 answer chose. The owner's
rationale: they trust the architecture built together, and budget and scope do
not justify outside review now.

**What this does not change.** Waiving a gate is not doing the review. The four
reviews are still not consulted (scorecard `reviewers` keeps each one
`not_yet_consulted`), so:

- no public copy may say that an independent, external or outside party has
  checked or will check this design;
- the stronger claim, that Adepthood cannot read your journal, is not yet
  certified and stays uncertified under B24
  ([#3076](https://github.com/Geoffe-Ga/adepthood/issues/3076));
- no copy may claim "end-to-end" or "operator-blind", on the strength of this
  amendment or of the phases it lets proceed.

**Re-entry trigger.** Revisit when there are real paying users or budget
allows. An independent review that then happens is recorded against the
matching `reviewers` entry as consulted, with name and date.

## Rejected alternatives

- **The status quo:** the operator reads every entry, which contradicts the
  premise.
- **A (operator-trusted, truthfully disclosed):** honest but operator-
  readable. The dossier's "A for beta" was rejected by the owner.
- **C (attested confidential compute):** it needs vendor hardware, spend and
  a real attestation spike, and the stored-data guarantee does not need it.
  It is kept only as a reopen trigger. C itself stays rejected after the
  2026-10-20 amendment: that amendment admits a vendor-attested runtime for
  the **inference** leg under Creek-Vault ADR-0016 Decision 3, and releases no key
  into an enclave and moves no stored content there.
- **E (managed vault, no operator blindness):** provider-managed custody is
  not operator-blind. Only its vault-local inference survives, inside BD and
  under Decision item 4: labelled on each use, and not operator-blind while
  it runs.

B and D are not rejected. Together they are the selection.

## Implementation plan

Four phases. Each can ship by itself and leaves the product more private than
it found it. Each lists its own exit tests. None starts crypto before its
review gate.

### Phase (a): BYOK-only cloud plus non-cloud credits

Remove the server `LLM_API_KEY` path for anything carrying a person's
content. **Move BYOK inference client-side:** the device calls the vendor
directly with the person's key. Retire the `X-LLM-API-Key` header and the
server-side BYOK call in `resolve_chat_api_key`, so neither the key nor the
content of a BYOK call reaches our server. Whether a browser can call each
vendor directly is checked in this phase. Where it cannot, that feature is
unavailable on web; it does not fall back to a server relay.

Route credit-funded requests only to the vault-local model, a managed
no-retention runtime we run, or a vendor-attested runtime verified under
Creek-Vault ADR-0016 Decision 3. Refuse otherwise, with no fallback. Every use of
either runtime is **labelled on each use** in the product, for example
"processed on Adepthood's private server, not stored", or "processed in an
attested private enclave run by `<vendor>`, not stored". Label every receipt
with payer and location (B07). This composes with #3096.

- **Shippable on its own:** yes, without crypto. It only narrows where
  content may go. Ship it now (Decision item 12). Until the managed runtime
  or B05's local model is live, it removes cloud AI for people without BYOK,
  and people are told that plainly.
- **Exit tests:** a provider-factory and socket spy records zero cloud calls
  without BYOK on every route (chat, marginalia, essays, detection,
  classification, transcription). A credit debit is present only beside a
  non-cloud receipt. A BYOK request recorded at the Adepthood server carries
  no synthetic canary and no `X-LLM-API-Key` header, because the BYOK call
  went from the device to the vendor. Every managed-runtime response reaches
  the person with its per-use label.
- **Owed before release:** the privacy and vendor-terms review, and B01's
  copy.

### Phase (b): client key generation and the encrypted-sync envelope

**First slice: enforce the CSP and add SRI** on the web client. Change
`frontend/nginx.conf` from a report-only CSP header to an
enforced `Content-Security-Policy`, and add Subresource Integrity to the
served bundles. This comes first because of the consequence in the Decision
section: enrolment is opt-in, web may not enrol before CSP plus SRI, and
native comes later, so **nobody can enrol until this slice ships**.
`test_custody_adr_names_enforcement_that_exists` pinned the report-only
header and was rewritten in the same change; it now pins the enforced one.

Then: Generate keys on the device. Use an AEAD envelope bound to owner,
object type, object id and version, with rollback defence. The proposed
primitives are libsodium sealed boxes and XChaCha20-Poly1305, pending the
reviewer. Wrap the data key under the passphrase and under the recovery
phrase (Decision item 11). Add a ciphertext column and version to each
in-scope table. Enrolled accounts write ciphertext only, autosave included,
and keep their BYOK provider key encrypted under the user-held key
(Decision item 13). Unenrolled accounts are unchanged.

- **Shippable on its own:** yes. The CSP and SRI slice ships alone. After
  it, enrolment opens as an opt-in cohort: synthetic accounts first, then a
  reviewed cohort. Web enrolment carries the web caveat until signed builds
  ship.
- **Gates:** the cryptography reviewer confirms the proposed primitives and
  envelope (D02-PRIMITIVES) before any real account enrols. Pairing and
  revocation (open under D03) must be answered before multi-device sync
  ships.
- **Exit tests:** B13's hostile-server canary test (DB dump, env keys and
  logs recover zero canaries). A swapped-row or cross-account ciphertext fails
  to open. A replayed old version is refused. A request spy shows autosave
  sends no plaintext.

### Phase (c): migration and plaintext retirement

Enrol existing accounts on their devices and re-encrypt their history. Delete
the server-key ciphertext and the derived plaintext. Withdraw Creek copies
(B04) and let backups expire (B08). Then retire `JOURNAL_ENCRYPTION_KEYS`
for journal content. Invert `test_custody_codec_has_no_per_principal_key`
and `test_server_env_keys_alone_recover_every_in_scope_journal_column`.

- **Shippable on its own:** yes, per account. Each enrolled account is done
  when its legacy copies are gone. The server key path is retired only after
  the last in-scope account migrates, or on the owner's retirement date (open
  question MIGRATION-RETIREMENT). Enrolment is opt-in for everyone for now
  (Decision item 10), so no account is migrated without choosing to be.
- **Gates:** the application-security hostile-admin review and B08's
  retention values.
- **Exit tests:** for a migrated account, no server-key ciphertext and no
  `DERIVED_FROM_PROSE` row or completion detection value remains (except
  values the owner kept readable), and Creek reports a confirmed withdrawal.
  The downgrade path refuses to restore operator-held keys.

### Phase (d): server features that need plaintext move to the device or vault

These features move one at a time: owner search (a local index), resonance
and marginalia, essays, completion detection, corpus and frequency
classification, and transcription. Until a feature moves, it refuses
protected content before any provider or client is constructed.

- **Shippable on its own:** yes, per feature. Each move restores one feature
  for enrolled accounts.
- **Gates:** B09 capability measurements for the declared devices, B05's
  vault-local model, and the Creek maintainer's review for vault-side
  features.
- **Exit tests:** with egress denied, a moved feature runs and dials nothing
  external. Unsupported devices get an honest "not available", never a cloud
  fallback.

The B13 epic body that carries this plan is drafted at
[`0009-b13-epic-draft.md`](0009-b13-epic-draft.md) for the owner to post.

## Amended records

- [ADR 0002](0002-intimate-content-local-routing.md): Decisions 2-4 are
  amended by an appended section.
- [ADR 0007](0007-demand-provisioned-confidential-vaults.md): Decisions 4
  and 6 are amended by an appended section.
- Creek-Vault ADR 0005, Creek-Vault ADR 0006 and Creek-Vault ADR 0007 are
  amended by appended sections in Creek-Vault (branch `w34/B12-creek`).
- Creek-Vault ADR-0016 (shared confidential warm inference pool) is not amended by
  this record; it is the record this record's 2026-10-20 and 2026-10-21
  amendment unblocks.
  Its Status clause makes Accepted conditional on that amendment merging, and
  its Decision 3 is the contract the admitted runtime is verified against.
  Decision 5 of that record keeps INTIMATE off the pool entirely, which this
  amendment does not change.
- Creek-Vault ADR 0014 is **superseded for journal content as a decided
  target**. The decision is that journal content in a managed vault will be
  ciphertext under the person's key once B13 phases (b) and (c) complete for
  that account. Until then, Creek-Vault ADR 0014 and ADR 0007 Decision 4 keep
  describing and governing that account's journal content, which stays
  operator-readable. Provider-managed custody stays for operational state
  (credentials, job state, configuration). Inference that sees plaintext falls
  under Decision item 4: labelled on each use, and not operator-blind while
  it runs.

- **2026-10-16 (#3437):** Decision items 3 and 4 are amended by the
  "Amendment 2026-10-16: managed vault + BYOK" section above, with the
  original text kept. Creek-Vault ADR 0015 records the vault's half.
- **2026-10-20 and 2026-10-21 (Creek-Vault#1849, Creek-Vault#1896):** Decision
  items 3 and 4 and the "Confidential compute (D05)" section are amended in
  place by the dated paragraphs above, with the original text kept. The
  2026-10-20 half admits the vendor-attested runtime and reopens D05 for the
  inference leg; the 2026-10-21 half names the vendor and records the three
  waivers with their substitutes. Creek-Vault ADR-0016 holds the vault's half,
  and takes effect only once this amendment merges.
- **2026-11-01 (release decision R1-1, split confirmed by the owner):** the
  2026-10-16 amendment's item 5 is amended by the "Amendment 2026-11-01: a
  stored key for background classification (R1-1)" section, with the original
  text kept. Creek-Vault ADR-0015's amendment of the same date records the
  vault's half.
- **2026-10-27 (release decision R5-1):** the "Reviewers" section's four
  independent reviews stop being phase gates, by the "Amendment 2026-10-27:
  reviewer gates waived by owner" section appended after it, with the original
  text kept. The reviews stay owed and every claim boundary stands.
- **2026-11-30 (owner decisions 5 and 5a, [ADR 0011](0011-vault-use-case-and-capacity.md)):**
  item 1's premise keeps governing Adepthood's own stores, and an activated
  managed vault becomes an explicit exception that keeps working plaintext
  under the safeguards of epic #3885, by the "Amendment 2026-11-30: an
  activated managed vault keeps working plaintext, under access safeguards"
  section, with the original text kept. Creek-Vault ADR 0014's supersession
  for journal content is withdrawn for the managed vault; Creek-Vault
  ADR-0019 records the vault's half.
- **2026-12-22 (#3816, open question 1 answered yes):** the 2026-10-16
  amendment's item 5 and the 2026-11-01 amendment's items 4 and 5 are widened
  to the voice pass by the "Amendment 2026-12-22: the voice pass relays the
  writer's key, as classification does" section, with the original text kept.
  Creek-Vault ADR-0015 is unchanged.

## Reopen triggers

- A key-non-possession prototype recovers protected canaries with server,
  DB, env and logs.
- No signed or pinned web delivery mechanism proves buildable, and per-platform
  scoping cannot be kept honest.
- D03 user testing shows the no-escrow loss rate is unacceptable. In that
  case revisit the recovery UX before revisiting escrow, and re-litigate
  escrow explicitly, never silently.
- B09 finds no supported device or vault configuration for non-cloud
  inference.
- A regulatory requirement forces a recovery path.
- A journal column leaves the server-key codec, or the codec gains a
  per-person key, so `test_custody_codec_has_no_per_principal_key` or
  `test_server_env_keys_alone_recover_every_in_scope_journal_column` fails.
  That is expected: it is the signal to update this record's Context and
  invert the tests.
- Confidential compute becomes affordable enough to set an operator-blind
  target for the runtime-we-control path, once D05 is proven (C).
- A vendor-attested runtime admitted on 2026-10-20 stops meeting Creek-Vault
  ADR-0016 Decision 3: attestation fails or is no longer verified per
  connection, the pin cannot be re-established, the vendor's assertion of
  condition (f) is refuted rather than merely unverified, or the vendor drops
  per-key caps. Then the
  Decision item 3 exception is withdrawn and the leg falls back to refusal:
  not to a cloud model on the app's key, and not to a second vendor either.
  The exception names Privatemode, so a replacement is a fresh owner decision
  under condition (h) rather than an operational substitution.
- The owner's budget for any phase is exceeded.

## Open owner questions

Mirrored in the scorecard's `open_owner_questions`. On 2026-10-07 the owner
answered RUNTIME, WEB-ANCHOR, WEB-ENROL, SCOPE, MIGRATION (opt-in), the D03
recovery factors, FEATURE-LOSS, NATIVE and BYOK-WEB, and proposed the
primitives. Those answers are Decision items 4 and 6-14. What is still open:

- **D03:** pairing, revocation, death or incapacity, malicious support
  requests, shared devices and offline export (detailed above).
- **MIGRATION-RETIREMENT:** the retirement date for server-held keys,
  dormant accounts, backup expiry values, and whether the protected label
  waits for backup expiry.
- **D02-PRIMITIVES:** reviewer confirmation of the proposed libsodium sealed
  boxes and XChaCha20-Poly1305, and the envelope format.

  *Implementation proposal (B13 phase (b) slice 2), still PROPOSED and not
  confirmed.* On 2026-10-14 (#3260) the owner chose adversarial AI reviews
  plus the owner's own review in place of an outside reviewer, so the
  independent-review gate is not met and no real account may enrol. The code
  in `frontend/src/crypto/` ships with tests only and nothing in the app
  imports it (`cryptoUnreachable.test.ts`). What it proposes:
  - **Library deviation from libsodium.** The enforced CSP is `script-src
    'self'` with no `'wasm-unsafe-eval'`, so a WASM build of libsodium cannot
    load on web. The proposal uses audited pure-JavaScript implementations
    instead, pinned exactly: `@noble/ciphers` 2.4.0 (XChaCha20-Poly1305),
    `@noble/hashes` 2.4.0 (Argon2id) and `@scure/bip39` 2.4.0 (recovery
    phrase). Known-answer tests pin draft-irtf-cfrg-xchacha-03 A.3.1 and
    RFC 9106 section 5.3.
  - **No sealed boxes yet.** Nothing in this slice needs public-key
    encryption. Pairing, the likely first user, stays open under D03.
  - **Envelope v1:** a format byte, a big-endian u64 object version, a fresh
    24-byte random nonce, then ciphertext and the 16-byte tag. The AAD is a
    length-prefixed encoding of a label, the format, a domain, and the owner,
    object type, object id and version. Opening takes a minimum version and
    refuses anything lower; an unknown or downgraded format fails closed.
  - **Key hierarchy:** a random 256-bit data key made on the device, wrapped
    once under an Argon2id key from the passphrase and once under one from a
    24-word BIP-39 recovery phrase (Decision item 11). Each wrap is a v1
    envelope bound to its purpose and owner. Proposed Argon2id parameters:
    64 MiB, 3 passes, 1 lane, about 1.2-1.5 s per derivation in Node 22.
    The public wrap refuses anything below that floor. Unwrap checks a stored
    record before deriving: Argon2id, one lane, a 16-byte salt, at least the
    floor, at most 10 passes and 256 MiB, and at most four times the
    production work. Without that check, a tampered record could stall or
    exhaust the client.
- **BYOK-CONSENT:** a proposal only. Is BYOK consent granted once per key,
  per feature, or per call?
- **INTIMATE-DEVICE:** may device-side inference, which is never remote,
  ever process INTIMATE? ADR 0002 Decision 1 and the skip-only interim stay
  unchanged until the owner decides.
- **BUDGET:** answered for now on 2026-10-14: no paid runtime, no paid
  reviews. Still open: any budget or staffing figure, if that changes.
- **REVIEWERS:** answered for now on 2026-10-14: adversarial AI reviews plus
  the owner's own. Still open: who the independent reviewers are, if one is
  ever engaged. Until then the independent-review gate is unmet.

## What this record does not unlock

No public claim. B24 ([#3076](https://github.com/Geoffe-Ga/adepthood/issues/3076))
must certify each claim, per platform, before any copy says "end-to-end",
"operator-blind" or "only you can read it". User-facing copy belongs to B01
([#3057](https://github.com/Geoffe-Ga/adepthood/issues/3057)). Until those
gates pass, the truthful description of today's system stands: the operator
holds the keys and can technically read stored journal text.
