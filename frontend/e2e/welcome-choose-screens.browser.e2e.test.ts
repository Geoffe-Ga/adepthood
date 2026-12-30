import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { expect, test } from '@playwright/test';

import { WELCOME_PANELS } from '../src/features/Welcome/welcomeContent';

import {
  ALL_SCREENS,
  arriveAtWelcome,
  openChooserAndContinue,
  screensWrite,
} from './welcomeBrowserSupport';

/**
 * The first-login screen chooser (#4017), across the wire: a new account turns
 * two screens off, the closing step names where in Settings to change them, and
 * Begin saves the choice to the account before the shell opens on the first
 * screen still shown. A reload proves the choice is the server's, not the tab's.
 */
test('turning Journal and Prompts off lands on Habits and survives a reload (#4017)', async ({
  page,
}) => {
  await arriveAtWelcome(page);
  const artifacts = join(__dirname, 'artifacts', 'welcome', 'screens');
  mkdirSync(artifacts, { recursive: true });
  for (let index = 0; index < WELCOME_PANELS.length - 1; index += 1) {
    await page.getByRole('button', { name: 'Next panel' }).click();
  }
  await openChooserAndContinue(page, join(artifacts, 'chooser.png'), ['journal', 'prompts']);
  const chosen = { ...ALL_SCREENS, enable_journal: false, enable_prompts: false };
  const saved = screensWrite(page, chosen);
  const seen = page.waitForResponse(
    (response) =>
      response.request().method() === 'PATCH' && new URL(response.url()).pathname === '/ui-flags',
  );

  await page.getByRole('button', { name: 'Begin the journey' }).click();

  const write = await saved;
  expect(write.status()).toBe(200);
  expect(await write.json()).toMatchObject(chosen);
  expect((await seen).status()).toBe(200);
  await expect(page.getByRole('button', { name: 'Open Habits menu' })).toBeVisible();

  const reread = page.waitForResponse(
    (response) =>
      response.request().method() === 'GET' &&
      new URL(response.url()).pathname === '/depth-preferences',
  );
  await page.reload();
  expect(await (await reread).json()).toMatchObject(chosen);
  await expect(page.getByTestId('welcome-screen')).toHaveCount(0);
  await page.getByRole('button', { name: 'Open Habits menu' }).click();
  await expect(page.getByTestId('drawer-nav-Habits')).toBeVisible();
  await expect(page.getByTestId('drawer-nav-Journal')).toHaveCount(0);
  await expect(page.getByTestId('drawer-nav-Prompts')).toHaveCount(0);
  await page.screenshot({ path: join(artifacts, 'after-reload.png'), animations: 'disabled' });
});
