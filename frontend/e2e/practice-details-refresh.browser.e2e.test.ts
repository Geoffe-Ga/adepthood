import { expect, test } from '@playwright/test';

import { frontendUrl, signUp, tokenFor } from './journalHabitsBrowserSupport';
import { adoptPractice, SEEDED_PRACTICE } from './routeWalk';

/**
 * Issue #3570 -- a practice's details have an address of their own.
 *
 * The page opened from the Practice drawer keeps its practice in the address
 * bar, so a refresh or a bookmark opens the same details, and Back still leads
 * to the Practice tab. An address that names no practice says so and offers the
 * way there, where it used to fall silently onto the Journal.
 */

/** The address a practice's details page keeps. */
const DETAILS_PATH = /\/practices\/(\d+)$/u;

test('a refreshed Practice details page stays open, and a damaged address says so', async ({
  page,
}) => {
  const email = await signUp(page, 'practice-details-refresh');
  const token = await tokenFor(page.request, email);
  const practiceId = await adoptPractice(page.request, token);

  await page.goto(`${frontendUrl()}/practice`);
  await page.getByRole('button', { name: 'Open Practice menu' }).click();
  await page.getByRole('dialog').getByTestId('practice-drawer-details').click();
  const name = page.getByTestId('practice-detail-name');
  await expect(name).toHaveText(SEEDED_PRACTICE);
  await expect(page).toHaveURL(DETAILS_PATH);
  expect(DETAILS_PATH.exec(page.url())?.[1]).toBe(String(practiceId));

  await page.reload();

  await expect(name).toHaveText(SEEDED_PRACTICE);
  await page.screenshot({ path: 'e2e/artifacts/practice-details-refreshed.png' });
  // The header's Back control still leads to the Practice tab after the refresh.
  await page.getByRole('link', { name: /back$/iu }).click();
  await expect(page.getByTestId('active-ritual-session')).toBeVisible();
  await expect(name).toHaveCount(0);

  await page.goto(`${frontendUrl()}/practices/not-a-practice`);
  await expect(page.getByTestId('practice-link-invalid')).toBeVisible();
  await page.screenshot({ path: 'e2e/artifacts/practice-details-damaged-address.png' });
  await page.getByTestId('practice-link-invalid-cta').click();
  await expect(page.getByTestId('active-ritual-session')).toBeVisible();
});
