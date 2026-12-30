import { afterAll, afterEach, beforeAll, describe, expect, it } from '@jest/globals';

import {
  answerModelCalls,
  finishedPage,
  HTTP_SERVICE_UNAVAILABLE,
  ownKey,
  providerCalls,
  recordedLane,
  refusal,
  SOURCE_UNAVAILABLE,
  wallet,
} from './vaultModelAnswers';

import { auth, journal, resonance, setTokenGetter } from '@/api';

/**
 * A letter, and a photographed page, for a writer whose vault can't do them.
 *
 * The lane's vault owner may have their writing read by their own vault and by
 * nothing else (#3061, #3156). A letter their vault can't write is refused as
 * one to try again: nothing is charged, the note keeps no letter, no source is
 * recorded for one, and asking once the vault answers writes it. No vault reads
 * photographs, so a page is refused the same way, before anything is charged.
 * The app's own AI provider is not called for either.
 */

const LANE_VAULT_NOTE = 'The lane vault reads this line back to you.';
const LANE_VAULT_LETTER = 'The lane vault wrote this letter back to you.';
/** One transparent pixel: the refusal comes before the image is looked at. */
const PIXEL =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='; // pragma: allowlist secret

describe("what the writer's own vault can't write or read", () => {
  const written: number[] = [];

  beforeAll(async () => {
    const { vaultOwnerEmail, vaultOwnerPassword } = recordedLane();
    const session = await auth.login({ email: vaultOwnerEmail, password: vaultOwnerPassword });
    setTokenGetter(() => session.token);
  });

  afterEach(async () => {
    // The vault is shared, so no setting may outlive the case that made it.
    await answerModelCalls('served');
  });

  afterAll(async () => {
    for (const entryId of written) await journal.delete(entryId);
    setTokenGetter(null);
  });

  it.each(['down', 'capped'] as const)(
    'leaves a letter unwritten and free, then writes it when asked again (vault %s)',
    async (as) => {
      const entryId = await finishedPage();
      written.push(entryId);
      const pass = await resonance.generate(entryId);
      const [note] = pass.marginalia;
      if (note === undefined) throw new Error('the vault left no note to write a letter for');
      expect(note.note).toBe(LANE_VAULT_NOTE);
      const walletBefore = await wallet();
      const providerBefore = await providerCalls();
      await answerModelCalls(as);

      const refused = await refusal(
        resonance.essay(note.id, { priceAcknowledged: true, apiKey: ownKey() }),
      );

      expect(refused.status).toBe(HTTP_SERVICE_UNAVAILABLE);
      expect(refused.detail).toBe(SOURCE_UNAVAILABLE);
      expect(await providerCalls()).toEqual(providerBefore);
      expect(await wallet()).toEqual(walletBefore);
      expect((await resonance.list(entryId)).items).toMatchObject([
        { id: note.id, essay: null, essay_source: null },
      ]);

      await answerModelCalls('served');
      const letter = await resonance.essay(note.id, { priceAcknowledged: true });

      expect(letter.essay).toBe(LANE_VAULT_LETTER);
      expect(await providerCalls()).toEqual(providerBefore);
    },
  );

  it('refuses a photographed page the same way, since no vault reads one', async () => {
    const walletBefore = await wallet();
    const providerBefore = await providerCalls();

    const refused = await journal
      .transcribePage({ imageBase64: PIXEL, mediaType: 'image/png', classification: 'personal' })
      .catch((error: unknown) => error);

    expect(refused).toMatchObject({
      status: HTTP_SERVICE_UNAVAILABLE,
      cause: { detail: SOURCE_UNAVAILABLE },
    });
    expect(await providerCalls()).toEqual(providerBefore);
    expect(await wallet()).toEqual(walletBefore);
  });
});
