import { expect, test, type Page } from '@playwright/test';

import { backendUrl, bearer, frontendUrl } from './journalHabitsBrowserSupport';
import { lane, loginVaultOwner } from './seedBrowserSupport';

import {
  READERS_HEADING,
  READERS_NOT_YOU,
  READERS_VAULT_RECORD_CHANGED,
} from '@/features/Settings/corpusReadersCopy';

/**
 * Who has read your Corpus (#3886): the writer opens Where your writing lives
 * and sees every request that could return their writing, from the app's own
 * copy of the vault's access log.
 *
 * Nothing on adepthood's side is stubbed. The lane's Creek vault is armed with
 * `POST /__lane/advertise-access-log`, which names `access-log`, lists 0.53 and
 * 0.54, and serves Creek's published success cell: four chained rows, two of
 * which could return writing -- an app reflection stamped with a session id no
 * session of this writer earned, and a wheel read under an operator grant
 * opened for support. Opening the screen makes the server copy them (the
 * chain checked), then answer the list from its copy.
 *
 * `POST /__lane/rewrite-access-log` then serves the log with row 2 removed and
 * every later row re-chained. The next view's copy pass finds it does not
 * continue the stored chain, keeps nothing of it, and the screen says the
 * vault's own record stopped matching the copy -- while the copied rows stay.
 *
 * Disarmed after each test: the lane vault is shared, and every other journey
 * expects a vault that predates 0.53.
 */

const HTTP_OK = 200;
const HTTP_UNAUTHORIZED = 401;
/** A phone-height viewport, as the other Settings frames use. */
const VIEWPORT_HEIGHT = 844;
const WIDTHS = [390, 1280] as const;
/** Who read under the published grant row, in the server's words. */
const SUPPORT_WORDS = 'Adepthood support, with your permission';

interface AccessLogAnswer {
  status: string;
  rows: { seq: number; who: string; not_started_by_you: boolean; reason_label: string | null }[];
  chain_broken_at: string | null;
}

async function laneControl(page: Page, control: string): Promise<void> {
  const response = await page.request.post(`${lane().vaultUrl}/__lane/${control}`, {
    headers: bearer(lane().vaultApiKey),
  });
  expect(response.status()).toBe(HTTP_OK);
}

test.afterEach(async ({ page }) => {
  await laneControl(page, 'withdraw-access-log');
});

/** Open Where your writing lives, returning the access-log answer the screen rendered. */
async function openReaders(page: Page): Promise<AccessLogAnswer> {
  await page.goto(`${frontendUrl()}/settings`);
  const read = page.waitForResponse(
    (r) => r.request().method() === 'GET' && new URL(r.url()).pathname === '/vault/access-log',
  );
  await page.getByTestId('settings-row-vault').click();
  const response = await read;
  expect(response.status()).toBe(HTTP_OK);
  return (await response.json()) as AccessLogAnswer;
}

for (const width of WIDTHS) {
  test(`lists who read the Corpus in plain words at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: VIEWPORT_HEIGHT });
    await laneControl(page, 'advertise-access-log');
    await loginVaultOwner(page);

    const answer = await openReaders(page);

    expect(answer.status).toBe('ok');
    expect(answer.rows.map((row) => row.seq)).toEqual([4, 1]);
    expect(answer.rows[0]?.who).toBe(SUPPORT_WORDS);
    expect(answer.rows[1]?.not_started_by_you).toBe(true);
    const list = page.getByTestId('corpus-readers');
    await expect(list.getByText(READERS_HEADING)).toBeVisible();
    await expect(list.getByTestId('corpus-readers-row-0')).toContainText(SUPPORT_WORDS);
    await expect(list.getByTestId('corpus-readers-reason-0')).toHaveText('You asked for help');
    await expect(list.getByTestId('corpus-readers-not-you-1')).toHaveText(READERS_NOT_YOU);
    const row = list.getByTestId('corpus-readers-row-0');
    await row.scrollIntoViewIfNeeded();
    const box = await row.boundingBox();
    expect(box !== null && box.x >= 0 && box.x + box.width <= width).toBe(true);
    const text = await list.textContent();
    expect(text).not.toContain('operator-grant');
    expect(text).not.toContain('s_7f3a9c');
  });
}

test('a vault log rewritten after it was copied is kept out and said so', async ({ page }) => {
  await page.setViewportSize({ width: WIDTHS[0], height: VIEWPORT_HEIGHT });
  await laneControl(page, 'advertise-access-log');
  await loginVaultOwner(page);
  await openReaders(page);

  await laneControl(page, 'rewrite-access-log');
  const answer = await openReaders(page);

  expect(answer.chain_broken_at).not.toBeNull();
  expect(answer.rows.map((row) => row.seq)).toEqual([4, 1]);
  await expect(page.getByTestId('corpus-readers-vault-record-changed')).toHaveText(
    READERS_VAULT_RECORD_CHANGED,
  );
  const unauthenticated = await page.request.get(`${backendUrl()}/vault/access-log`);
  expect(unauthenticated.status()).toBe(HTTP_UNAUTHORIZED);
});
