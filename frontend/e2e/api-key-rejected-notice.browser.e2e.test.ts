import { expect, test, type Page, type Request } from '@playwright/test';

import { BYOK_HUB_DISCLOSURE } from '../src/features/Settings/byokDisclosure';
import {
  KEY_REJECTED_HUB_DESCRIPTION,
  KEY_REJECTED_NOTICE,
} from '../src/features/Settings/byokOnlyCopy';

import { frontendUrl } from './journalHabitsBrowserSupport';
import { loginVaultOwner } from './seedBrowserSupport';
import { stageRows } from './vaultPipelineBrowserSupport';

/**
 * Settings says so when the writer's AI provider refused the key their Corpus
 * spent, and stops saying it once a newer pass lands with a key (#4132).
 *
 * The lane vault calls no provider, so nothing over the wire is ever refused:
 * the two passes are arranged in the lane database
 * (`tests.e2e.pipeline_stage_rows arrange --keyed-pass`), a voice pass refused
 * on the key and then a sort that landed. Everything after that is the real
 * seam: `GET /vault/connection` reads those rows, and the Settings hub and the
 * API key screen each read that answer. A voice pass, because the notice once
 * watched sorting alone (#3816).
 */

const HTTP_OK = 200;

interface ConnectionAnswer {
  classification_key_rejected: boolean;
}

/**
 * Do something that opens a screen, and answer what `GET /vault/connection` told it.
 *
 * Only a read asked after this call counts. The screen being left can still be
 * waiting on one it asked before the row was arranged, and that one is out of date.
 */
async function connectionReadBy(page: Page, open: () => Promise<unknown>): Promise<boolean> {
  const asked = new Set<Request>();
  const note = (request: Request) => asked.add(request);
  page.on('request', note);
  const read = page.waitForResponse(
    (response) =>
      asked.has(response.request()) &&
      response.request().method() === 'GET' &&
      new URL(response.url()).pathname === '/vault/connection',
  );
  await open();
  const response = await read;
  page.off('request', note);
  expect(response.status()).toBe(HTTP_OK);
  return ((await response.json()) as ConnectionAnswer).classification_key_rejected;
}

let arrangedFrom: number | null = null;

test.afterEach(() => {
  if (arrangedFrom === null) return;
  // Clears both arranged passes: the second was written after the first.
  stageRows('clear', ['--from-id', String(arrangedFrom)]);
  arrangedFrom = null;
});

test('a key refused on a voice pass is named in Settings until a newer sort lands', async ({
  page,
}) => {
  test.setTimeout(120_000);
  await loginVaultOwner(page);
  const row = page.getByTestId('settings-row-api-key');
  const openHub = () => page.goto(`${frontendUrl()}/settings`);
  const openApiKey = () => row.click();
  const notice = page.getByTestId('key-rejected-notice');

  const refused = stageRows('arrange', ['--keyed-pass', 'refused-voice']);
  arrangedFrom = (refused as { from_id: number }).from_id;
  expect(await connectionReadBy(page, openHub)).toBe(true);
  await expect(row).toContainText(KEY_REJECTED_HUB_DESCRIPTION);
  await expect(row).not.toContainText(BYOK_HUB_DISCLOSURE);
  expect(await connectionReadBy(page, openApiKey)).toBe(true);
  await expect(page.getByTestId('api-key-settings-screen')).toBeVisible();
  await expect(notice).toHaveText(KEY_REJECTED_NOTICE);

  stageRows('arrange', ['--keyed-pass', 'landed-sort']);
  expect(await connectionReadBy(page, openHub)).toBe(false);
  await expect(row).toContainText(BYOK_HUB_DISCLOSURE);
  await expect(row).not.toContainText(KEY_REJECTED_HUB_DESCRIPTION);
  expect(await connectionReadBy(page, openApiKey)).toBe(false);
  // The key field stands, so the screen is read in full and the notice is not merely late.
  await expect(page.getByTestId('api-key-input')).toBeVisible();
  await expect(notice).toHaveCount(0);
});
