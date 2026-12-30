import { expect, test, type Locator, type Page } from '@playwright/test';

import { frontendUrl } from './journalHabitsBrowserSupport';
import { loginVaultOwner } from './seedBrowserSupport';
import { passesAsked, stageRows, vaultControl } from './vaultPipelineBrowserSupport';

import {
  FIX_NOW_LABEL,
  FIX_NOW_LEAD,
  FIX_NOW_STARTED,
} from '@/features/Settings/vaultDashboardCopy';

/**
 * "Try to fix now" on "Your Corpus" (#3849): one press sends the whole ladder
 * over the Corpus again, and the page follows it to the end on its own.
 *
 * The unfinished stages are arranged in the lane database, because the lane's
 * vault answers every pass cleanly. Everything after that is the real wire:
 * the press, the server's 202, the `on_demand` pass it records, the vault's own
 * ledger of what it was asked, and the dashboard's own poll. The vault's
 * durable classification job is held, so "Running" is the server's answer and
 * the page can be read while the pass is going.
 */

const PHONE = { width: 390, height: 844 } as const;
const HTTP_OK = 200;
const HTTP_ACCEPTED = 202;
const RUN_PATH = '/vault/pipeline/run';
const DASHBOARD_PATH = '/vault/pipeline';
const LADDER = ['classify', 'embeddings', 'eddies', 'threads'] as const;
/** Generous: three rungs climb on the server's tick, read by a ten-second poll. */
const LADDER_SETTLE_MS = 90_000;

type StoredStages = Record<string, { outcome: string; trigger: string }>;

function storedStages(): StoredStages {
  return stageRows('show') as StoredStages;
}

function statusOf(page: Page, stage: (typeof LADDER)[number]): Locator {
  return page.getByTestId(`vault-pass-status-${stage}`);
}

let arrangedFrom: number | null = null;

test.afterEach(async ({ page }) => {
  await vaultControl(page, 'disable-pipeline');
  if (arrangedFrom !== null) {
    stageRows('clear', ['--from-id', String(arrangedFrom)]);
    arrangedFrom = null;
  }
});

test('Try to fix now runs every stage again, and the page follows it to the end', async ({
  page,
}) => {
  test.setTimeout(180_000);
  await page.setViewportSize(PHONE);
  await loginVaultOwner(page);
  // Arranged first: it closes earlier journeys' upload runs, whose passes the
  // server could otherwise start here the moment the pipeline is on (#3810).
  arrangedFrom = (stageRows('arrange') as { from_id: number }).from_id;
  await vaultControl(page, 'enable-pipeline');
  await page.goto(`${frontendUrl()}/settings`);
  await page.getByTestId('settings-row-vault').click();
  await page.getByTestId('vault-open-dashboard').click();

  // Something did not finish, so the page says so once and offers the one press.
  await expect(statusOf(page, 'embeddings')).toHaveText("Didn't finish");
  const offer = page.getByTestId('vault-fix-now');
  const button = page.getByTestId('vault-fix-now-button');
  await expect(offer.getByText(FIX_NOW_LEAD)).toBeVisible();
  await expect(button).toHaveText(FIX_NOW_LABEL);
  const before = (await passesAsked(page)).length;

  const pressed = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === RUN_PATH && response.request().method() === 'POST',
  );
  await button.click();
  const started = await pressed;
  expect(started.status()).toBe(HTTP_ACCEPTED);
  expect(await started.json()).toEqual({ state: 'started' });

  // The server recorded the pass under its own scope and asked the vault for its
  // first rung; the page shows it going, and offers no second press beside it.
  expect(storedStages().classify).toEqual({ outcome: 'attempted', trigger: 'on_demand' });
  expect((await passesAsked(page)).slice(before)).toEqual([
    expect.objectContaining({ path: '/v1/classifications' }),
  ]);
  await expect(page.getByTestId('vault-fix-now-note')).toHaveText(FIX_NOW_STARTED);
  await expect(statusOf(page, 'classify')).toHaveText('Running');
  await expect(button).toHaveCount(0);

  // Nothing is pressed from here on: the vault finishes, and the page reads again by itself.
  const reread = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === DASHBOARD_PATH && response.request().method() === 'GET',
  );
  await vaultControl(page, 'release-pipeline-jobs');
  expect((await reread).status()).toBe(HTTP_OK);
  for (const stage of LADDER) {
    await expect(statusOf(page, stage)).toHaveText(/^Done/u, { timeout: LADDER_SETTLE_MS });
  }
  await expect
    .poll(() => storedStages(), { timeout: LADDER_SETTLE_MS })
    .toEqual(
      Object.fromEntries(
        LADDER.map((stage) => [stage, { outcome: 'completed', trigger: 'on_demand' }]),
      ),
    );
  expect((await passesAsked(page)).slice(before)).toEqual([
    expect.objectContaining({ path: '/v1/classifications' }),
    expect.objectContaining({ path: '/v1/links', linkMethod: 'embeddings' }),
    expect.objectContaining({ path: '/v1/links', linkMethod: 'eddies' }),
    expect.objectContaining({ path: '/v1/links', linkMethod: 'threads' }),
  ]);

  // Everything is done, so there is nothing left to offer a fix for.
  await expect(button).toHaveCount(0);
});
