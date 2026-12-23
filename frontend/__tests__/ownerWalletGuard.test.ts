import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from '@jest/globals';

/**
 * Browser specs share one vault owner and its 20 monthly messages, so a file
 * that keeps what it spends can fail whichever file happens to run after it.
 * This holds every spec that asks for a reading on that account to giving it
 * back, however the files are dealt out between runners.
 */

const E2E_DIR = join(__dirname, '..', 'e2e');
const USES_OWNER = /vaultOwnerEmail|\bloginVaultOwner\b/u;
const ASKS_FOR_A_READING = /\/resonance[`'"]|\/essay[`'"]|name: 'Get resonance'/u;
const GIVES_BACK = /^giveBackOwnerSpending\(\);$/mu;

const spenders = readdirSync(E2E_DIR)
  .filter((name) => name.endsWith('.browser.e2e.test.ts'))
  .map((name) => ({ name, text: readFileSync(join(E2E_DIR, name), 'utf8') }))
  .filter(({ text }) => USES_OWNER.test(text) && ASKS_FOR_A_READING.test(text));

describe("specs that spend the shared vault owner's allowance", () => {
  it('are found, money-copy among them', () => {
    expect(spenders.map(({ name }) => name)).toContain('money-copy.browser.e2e.test.ts');
  });

  it.each(spenders)('$name gives back what it spends', ({ text }) => {
    expect(text).toMatch(GIVES_BACK);
  });
});
