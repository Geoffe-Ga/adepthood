import { describe, expect, it } from '@jest/globals';

import {
  MANAGED_STORAGE_ACCESS,
  MANAGED_STORAGE_LIMIT,
  MANAGED_STORAGE_OPERATOR_ACCESS,
  PUBLISHED_MANAGED_VAULT_SAFEGUARDS,
  managedStorageAccess,
  managedStorageLimit,
} from '../managedVaultAccessCopy';

import {
  MANAGED_VAULT_SURFACES,
  bannedPhrasesIn,
  shownStrings,
} from '@/testing/managedVaultCopyBans';

const OWN_STORAGE = 'If you need storage that nobody else runs, connect storage you run yourself.';

describe('who can read managed storage (#3890)', () => {
  it('says plainly that the people who run it can technically read it', () => {
    expect(MANAGED_STORAGE_OPERATOR_ACCESS).toBe(
      'The people who run managed storage can technically read what is stored in it.',
    );
  });

  it('names no safeguard until its claim-ledger entry is published', () => {
    // C25-C29 in docs/legal/claim-ledger.json are all withheld today. The
    // backend publish gate fails if a withheld sentence is added here.
    expect(PUBLISHED_MANAGED_VAULT_SAFEGUARDS).toEqual([]);
  });

  it('with no safeguard published, says only how to avoid the access', () => {
    expect(managedStorageLimit([])).toBe(OWN_STORAGE);
    expect(MANAGED_STORAGE_LIMIT).toBe(OWN_STORAGE);
  });

  it('beside published safeguards, says what they do and do not do', () => {
    expect(managedStorageLimit(['A safeguard.'])).toBe(
      `These make reading your Corpus rare, deliberate and visible to you. They do not make it impossible. ${OWN_STORAGE}`,
    );
  });

  it('puts the core sentence first, then each safeguard, then the limit', () => {
    expect(managedStorageAccess(['One.', 'Two.'])).toBe(
      `${MANAGED_STORAGE_OPERATOR_ACCESS} One. Two. ${managedStorageLimit(['One.', 'Two.'])}`,
    );
    expect(MANAGED_STORAGE_ACCESS).toBe(`${MANAGED_STORAGE_OPERATOR_ACCESS} ${OWN_STORAGE}`);
  });
});

describe('the managed-vault copy sweep (#3890)', () => {
  it.each(MANAGED_VAULT_SURFACES)('%s says nothing confidential, sealed or blind', (surface) => {
    const strings = shownStrings(surface);
    expect(strings.length).toBeGreaterThan(0);
    expect(strings.flatMap(bannedPhrasesIn)).toEqual([]);
  });

  it.each([
    ['It is end-to-end encrypted.', ['end-to-end']],
    ['Adepthood cannot read it.', ['cannot read']],
    ['We can’t read it, and it is CONFIDENTIAL.', ['confidential', 'can’t read']],
    [
      'Runs in an enclave, zero-knowledge, operator-blind.',
      ['enclave', 'zero-knowledge', 'operator-blind'],
    ],
  ])('catches %j', (text, expected) => {
    expect(bannedPhrasesIn(text)).toEqual(expected);
  });

  it('reads shown text only, never identifiers or comments', () => {
    const strings = shownStrings('features/Settings/managedVaultAccessCopy.ts');
    expect(strings).toContain(MANAGED_STORAGE_OPERATOR_ACCESS);
    expect(strings.some((text) => text.includes('claim-ledger'))).toBe(false);
  });
});
