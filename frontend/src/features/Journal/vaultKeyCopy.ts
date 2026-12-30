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
 * Where the words go when the app itself asks with the writer's key (#3057).
 *
 * The server picks the provider from the same key prefix, so a known vendor is
 * the one that receives them. It follows the price line, which says who pays.
 */
export function ownKeyDestination(vendor: VaultKeyVendor): string {
  return `What is sent goes to ${VENDOR_NAMES[vendor]}.`;
}

/**
 * What the owner is asked a key for (#3815): a new upload run, a sort pressed
 * again from its row on the Corpus dashboard, or the Voice row pressed again
 * (#3816; ADR 0009, amendment 2026-12-22).
 */
export type KeyConsentOccasion = 'upload' | 'retry' | 'voice';

/** The words of the once-per-press question about the owner's own key. */
export interface KeyConsentCopy {
  title: string;
  body: string;
  /** Who pays, in the {@link vaultKeyCost} style. */
  cost: string;
  confirm: string;
  decline: string;
}

/** What a press sends to the vendor, and what for, in the body's first sentence. */
const KEY_CONSENT_SENDS: Record<KeyConsentOccasion, (_vendor: string) => string> = {
  upload: (vendor) => `the writing in this upload to ${vendor} to sort it`,
  retry: (vendor) => `the writing it has not sorted yet to ${vendor} to sort it`,
  voice: (vendor) => `passages of your writing to ${vendor} so it can learn how you write`,
};

/** What waits for AI when the owner says no. */
const KEY_CONSENT_WITHOUT: Record<KeyConsentOccasion, string> = {
  upload: 'sorting',
  retry: 'sorting',
  voice: 'Voice',
};

const KEY_CONSENT_TITLE: Record<KeyConsentOccasion, (_vendor: string) => string> = {
  upload: (vendor) => `Use your own ${vendor} key for this upload?`,
  retry: (vendor) => `Use your own ${vendor} key to sort your writing?`,
  voice: (vendor) => `Use your own ${vendor} key to learn your voice?`,
};

/**
 * The question asked before a press may spend the owner's own key (#3815).
 *
 * It says only what is true today: the key sorts the writing, or -- pressed from
 * the Voice row -- learns the owner's voice from it. Linking takes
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
    body: `Your Corpus will send ${KEY_CONSENT_SENDS[occasion](name)}. Intimate writing is never sent. Without your key, ${KEY_CONSENT_WITHOUT[occasion]} waits for AI.`,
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
