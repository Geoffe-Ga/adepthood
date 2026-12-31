import { expect, test, type Page } from '@playwright/test';

import { frontendUrl } from './journalHabitsBrowserSupport';
import { loginVaultOwner } from './seedBrowserSupport';
import { vaultControl } from './vaultPipelineBrowserSupport';

/**
 * Your Corpus while the Corpus answers its handshake and cannot say what it
 * holds (#4209, #4210): one small line and nothing to press, the numbers it
 * last gave still on the page, and both halves filling in by themselves.
 *
 * Nothing on adepthood's side is stubbed: the lane's Creek vault answers its
 * two reads `503 unavailable` between `fail-corpus-reads` and
 * `answer-corpus-reads`, and the page's own retry finds it back.
 */

const PHONE = { width: 390, height: 844 } as const;
const STILL_LOADING = 'Still loading from your Corpus.';
const LAST_NUMBERS = 'These are its last numbers.';
const PRAXIS_LOADING = 'Still loading your praxis pages.';
/** The page's first quiet retry is five seconds on; this leaves room for the read itself. */
const FILLED_IN_MS = 20_000;

async function openDashboard(page: Page): Promise<void> {
  await page.getByTestId('settings-row-vault').click();
  await page.getByTestId('vault-open-dashboard').click();
  await expect(page.getByTestId('vault-dashboard-creek')).toBeVisible();
}

test.afterEach(async ({ page }) => {
  await vaultControl(page, 'answer-corpus-reads');
  await vaultControl(page, 'withdraw-praxis');
  await vaultControl(page, 'withdraw-pipeline-status');
});

test('a Corpus that cannot say what it holds is one line, and the page fills in by itself', async ({
  page,
}) => {
  await page.setViewportSize(PHONE);
  await loginVaultOwner(page);
  await vaultControl(page, 'advertise-pipeline-status');
  await vaultControl(page, 'advertise-praxis');
  await vaultControl(page, 'fail-corpus-reads');
  await page.goto(`${frontendUrl()}/settings`);
  await openDashboard(page);

  const line = page.getByTestId('vault-dashboard-still-loading');
  await expect(line).toHaveText(STILL_LOADING);
  await expect(page.getByTestId('vault-praxis-loading')).toHaveText(PRAXIS_LOADING);
  // Settings stays mounted beneath, so only this screen is asked.
  const screen = page.getByTestId('vault-dashboard-screen');
  await expect(screen.getByRole('button', { name: /try again|check now/iu })).toHaveCount(0);
  await expect(screen.getByText(/reachable/iu)).toHaveCount(0);

  // The Corpus says what it holds again: nothing is pressed.
  await vaultControl(page, 'answer-corpus-reads');
  await expect(page.getByTestId('vault-dashboard-shape')).toBeVisible({ timeout: FILLED_IN_MS });
  await expect(page.getByTestId('vault-praxis-summary')).toBeVisible({ timeout: FILLED_IN_MS });
  await expect(line).toHaveCount(0);

  // It stops again: what it last said stays, and the line says so.
  await vaultControl(page, 'fail-corpus-reads');
  await page.goBack();
  await page.getByTestId('vault-open-dashboard').click();
  await expect(line).toHaveText(`${STILL_LOADING} ${LAST_NUMBERS}`);
  await expect(page.getByTestId('vault-dashboard-shape')).toBeVisible();
  await expect(page.getByTestId('vault-praxis-summary')).toBeVisible();
  await page.screenshot({ path: 'test-results/still-loading-390.png' });
});
