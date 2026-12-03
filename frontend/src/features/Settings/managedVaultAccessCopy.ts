/**
 * Who can read managed storage, and what is done about it (#3890).
 *
 * The owner decided on 2026-11-30 that a managed vault keeps working plaintext
 * so its pipeline can run unattended. The people who run it can therefore
 * read it, and every surface that offers or shows managed storage says so in
 * one plain sentence that is never softened.
 *
 * The safeguards against that access (epic #3885) are claims C25-C29 of
 * ``docs/legal/claim-ledger.json``. A safeguard sentence joins
 * {@link PUBLISHED_MANAGED_VAULT_SAFEGUARDS} only after its claim is certified
 * and published; the backend publish gate
 * (``backend/tests/scripts/test_managed_vault_safeguard_claims.py``) fails if a
 * withheld sentence appears here or anywhere else in the app.
 */

/** The core sentence: true today, and kept whatever ships. */
export const MANAGED_STORAGE_OPERATOR_ACCESS =
  'The people who run managed storage can technically read what is stored in it.';

/** Each published safeguard sentence, in ledger order. None is published yet. */
export const PUBLISHED_MANAGED_VAULT_SAFEGUARDS: readonly string[] = [];

/** What the safeguards do and do not do, said only once there is one to describe. */
const SAFEGUARDS_DO_NOT_PREVENT =
  'These make reading your Corpus rare, deliberate and visible to you. They do not make it impossible.';

/**
 * The way to storage nobody else runs. It does not say "nobody else can read":
 * Adepthood's server still holds the address and key of storage a person runs
 * (docs/legal/privacy-policy.md).
 */
const OWN_STORAGE = 'If you need storage that nobody else runs, connect storage you run yourself.';

/** The limit, always beside the safeguards: what they leave possible, and the alternative. */
export function managedStorageLimit(safeguards: readonly string[]): string {
  return safeguards.length > 0 ? `${SAFEGUARDS_DO_NOT_PREVENT} ${OWN_STORAGE}` : OWN_STORAGE;
}

/** The whole statement: the core sentence, each published safeguard, then the limit. */
export function managedStorageAccess(safeguards: readonly string[]): string {
  return [MANAGED_STORAGE_OPERATOR_ACCESS, ...safeguards, managedStorageLimit(safeguards)].join(
    ' ',
  );
}

/** The limit as it stands today. */
export const MANAGED_STORAGE_LIMIT = managedStorageLimit(PUBLISHED_MANAGED_VAULT_SAFEGUARDS);

/** The whole statement as it stands today. */
export const MANAGED_STORAGE_ACCESS = managedStorageAccess(PUBLISHED_MANAGED_VAULT_SAFEGUARDS);
