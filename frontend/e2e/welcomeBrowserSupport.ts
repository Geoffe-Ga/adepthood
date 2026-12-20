/**
 * Shared steps for the welcome's browser journeys: real signup into a fresh
 * account's welcome, and the screen chooser (#4017) that follows its panels.
 */
import { randomBytes } from 'node:crypto';

import { expect, type Page } from '@playwright/test';

import { DEPTHS_SETTINGS_PATH, SCREEN_GROUPS } from '../src/features/Depth/screens';
import { WELCOME_DONE_STEP, WELCOME_SCREENS_STEP } from '../src/features/Welcome/welcomeContent';

import { frontendUrl } from './journalHabitsBrowserSupport';
import { freshLicenseKey } from './licenseKey';

/** Wait for the next read of the server-owned UI flags. */
export function uiFlagsRead(page: Page) {
  return page.waitForResponse(
    (response) =>
      response.request().method() === 'GET' && new URL(response.url()).pathname === '/ui-flags',
  );
}

/** Enter through real signup and verify this account has not seen the welcome. */
export async function arriveAtWelcome(page: Page): Promise<void> {
  await page.goto(`${frontendUrl()}/get-started`);
  await page.getByRole('button', { name: 'I have a license key' }).click();
  await page
    .getByRole('textbox', { name: 'Email' })
    .fill(`welcome-${randomBytes(6).toString('hex')}@example.com`);
  await page
    .getByRole('textbox', { name: 'Password', exact: true })
    .fill('Welcome-browser-passphrase');
  await page.getByRole('textbox', { name: 'Confirm password' }).fill('Welcome-browser-passphrase');
  await page.getByRole('textbox', { name: 'Gumroad license key' }).fill(freshLicenseKey());
  const flagsRead = uiFlagsRead(page);
  await page.getByRole('button', { name: 'Create account' }).click();
  const flags = await flagsRead;
  expect(flags.status()).toBe(200);
  expect(await flags.json()).toMatchObject({ has_seen_welcome: false });
  await expect(page.getByTestId('welcome-screen')).toBeVisible();
}

/** Every screen the chooser starts with: all six on. */
export const ALL_SCREENS = {
  enable_journal: true,
  enable_prompts: true,
  enable_habits: true,
  enable_practices: true,
  enable_course: true,
  enable_map: true,
};

/** Whether a PATCH body carries exactly ``choices``, whatever its key order. */
function sameChoices(body: Record<string, boolean>, choices: Record<string, boolean>): boolean {
  const keys = Object.keys(choices);
  return (
    Object.keys(body).length === keys.length && keys.every((key) => body[key] === choices[key])
  );
}

/** Wait for the chooser's one PATCH of the depth preferences, carrying ``choices``. */
export function screensWrite(page: Page, choices: Record<string, boolean>) {
  return page.waitForResponse(
    (response) =>
      response.request().method() === 'PATCH' &&
      new URL(response.url()).pathname === '/depth-preferences' &&
      sameChoices(response.request().postDataJSON() as Record<string, boolean>, choices),
  );
}

/** Open the chooser from the last panel, check every pitch, and reach the closing step. */
export async function openChooserAndContinue(
  page: Page,
  framePath: string,
  turnOff: readonly string[] = [],
): Promise<void> {
  await page.getByRole('button', { name: 'Choose your screens' }).click();
  const chooser = page.getByTestId('welcome-screens-step');
  await expect(chooser.getByText(WELCOME_SCREENS_STEP.body, { exact: true })).toBeVisible();
  for (const group of SCREEN_GROUPS) {
    await expect(chooser.getByText(group.pitch, { exact: true })).toBeVisible();
  }
  for (const key of turnOff) {
    await chooser.getByTestId(`welcome-screens-toggle-${key}`).getByRole('switch').click();
  }
  await page.screenshot({ path: framePath, animations: 'disabled' });
  await page.getByRole('button', { name: 'Save my screens' }).click();
  const done = page.getByTestId('welcome-done-step');
  await expect(done.getByText(WELCOME_DONE_STEP.body, { exact: true })).toBeVisible();
  await expect(done.getByText(DEPTHS_SETTINGS_PATH, { exact: false })).toBeVisible();
}
