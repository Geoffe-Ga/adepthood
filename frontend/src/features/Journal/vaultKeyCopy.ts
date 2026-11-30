/**
 * The words for a reading or letter a managed vault writes with the writer's own key (#3437).
 *
 * ADR 0009's 2026-10-16 amendment: with a managed vault and a key of their own,
 * a writer's vault writes their readings and letters with that key, and the key
 * pays instead of BotMason credits. Each such use is labelled, before it runs
 * (the price line, in the future tense, naming the vault as the hop) and after
 * (the receipt's payment route, which says who paid, under the provider line
 * that says who wrote). The label names the vendor, never the key.
 */
import type { z } from 'zod';

import type { vaultKeyVendorSchema } from '@/api/schemas';
import { providerForKey } from '@/features/Settings/byokProviders';

export type VaultKeyVendor = z.infer<typeof vaultKeyVendorSchema>;

const VENDOR_NAMES: Record<VaultKeyVendor, string> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
};

/** The receipt's payment route for a pass the vault wrote with the writer's key. */
export function vaultKeyReceiptLabel(vendor: VaultKeyVendor): string {
  return `Paid by your own ${VENDOR_NAMES[vendor]} key, through your Corpus`;
}

/** The price line before a reading or letter the vault will write with the writer's key. */
export function vaultKeyCost(vendor: VaultKeyVendor, noun: string): string {
  return `Your Corpus will write this ${noun} with your own ${VENDOR_NAMES[vendor]} key. Your key pays for it, not your BotMason messages.`;
}

/**
 * What the owner is asked a key for (#3815): a new upload run, or a sort
 * pressed again from its row on the Corpus dashboard.
 */
export type KeyConsentOccasion = 'upload' | 'retry';

/** The words of the once-per-press question about the owner's own key. */
export interface KeyConsentCopy {
  title: string;
  body: string;
  /** Who pays, in the {@link vaultKeyCost} style. */
  cost: string;
  confirm: string;
  decline: string;
}

const KEY_CONSENT_WRITING: Record<KeyConsentOccasion, string> = {
  upload: 'the writing in this upload',
  retry: 'the writing it has not sorted yet',
};

const KEY_CONSENT_TITLE: Record<KeyConsentOccasion, (_vendor: string) => string> = {
  upload: (vendor) => `Use your own ${vendor} key for this upload?`,
  retry: (vendor) => `Use your own ${vendor} key to sort your writing?`,
};

/**
 * The question asked before a press may spend the owner's own key (#3815).
 *
 * It says only what is true today: the key sorts the writing. Linking takes
 * no key of the owner's until the software behind the Corpus accepts one there
 * (Geoffe-Ga/Creek-Vault#2154), so the question does not promise it.
 */
export function keyConsentCopy(
  vendor: VaultKeyVendor,
  occasion: KeyConsentOccasion,
): KeyConsentCopy {
  const name = VENDOR_NAMES[vendor];
  return {
    title: KEY_CONSENT_TITLE[occasion](name),
    body: `Your Corpus will send ${KEY_CONSENT_WRITING[occasion]} to ${name} to sort it. Intimate writing is never sent. Without your key, sorting waits for AI.`,
    cost: 'Your key pays for it, not your BotMason messages.',
    confirm: 'Use my key',
    decline: 'Not now',
  };
}

/** The vendor a stored key belongs to, read from its prefix; ``null`` without a usable key. */
export function vaultKeyVendorFor(key: string | null): VaultKeyVendor | null {
  if (key === null) return null;
  return providerForKey(key.trim())?.id ?? null;
}
