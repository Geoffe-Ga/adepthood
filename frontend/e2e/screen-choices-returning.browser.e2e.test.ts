import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { expect, test, type Page, type Route } from '@playwright/test';

import { RETURNING_SCREENS_STEP } from '../src/features/Welcome/welcomeContent';

import { backendUrl, bearer, sessionFor, signUp } from './journalHabitsBrowserSupport';
import { ALL_SCREENS, screensWrite } from './welcomeBrowserSupport';

const HTTP_OK = 200;
const HABITS_MENU = 'Open Habits menu';
const JOURNAL_MENU = 'Open Journal menu';

/** Wait for the PATCH that records the one-time chooser answered. */
function chooserAnswered(page: Page) {
  return page.waitForResponse(
    (response) =>
      response.request().method() === 'PATCH' &&
      new URL(response.url()).pathname === '/ui-flags' &&
      (response.request().postDataJSON() as Record<string, unknown>).screen_chooser_pending ===
        false,
  );
}

/**
 * Two #4047 follow-ups across the wire (#4017).
 *
 * An account that saw the welcome before the screen chooser existed is offered
 * the chooser once, on its own: it chooses, the server records the chooser
 * answered, and a reload never offers it again.
 *
 * The device then remembers those choices for the account, so a cold start
 * opens on the first screen kept -- Habits -- while GET /depth-preferences is
 * still unanswered, instead of flashing the Journal until the server replies.
 */
test('an older account is offered the chooser once, and a cold start opens on its choices', async ({
  page,
}) => {
  const email = await signUp(page, 'returning-chooser');
  // Arrange the account as one that predates the chooser: welcome seen, chooser owed.
  const { token } = await sessionFor(page.request, email);
  const owed = await page.request.patch(`${backendUrl()}/ui-flags`, {
    headers: bearer(token),
    data: { screen_chooser_pending: true },
  });
  expect(owed.status()).toBe(HTTP_OK);
  const artifacts = join(__dirname, 'artifacts', 'welcome', 'returning');
  mkdirSync(artifacts, { recursive: true });

  await page.reload();

  const chooser = page.getByTestId('welcome-screens-step');
  await expect(chooser.getByText(RETURNING_SCREENS_STEP.eyebrow, { exact: true })).toBeVisible();
  await expect(chooser.getByText(RETURNING_SCREENS_STEP.body, { exact: true })).toBeVisible();
  await expect(page.getByTestId('welcome-pager')).toHaveCount(0);
  for (const key of ['journal', 'prompts']) {
    await chooser.getByTestId(`welcome-screens-toggle-${key}`).getByRole('switch').click();
  }
  await page.screenshot({ path: join(artifacts, 'chooser.png'), animations: 'disabled' });
  await page.getByRole('button', { name: 'Save my screens' }).click();
  const chosen = { ...ALL_SCREENS, enable_journal: false, enable_prompts: false };
  const saved = screensWrite(page, chosen);
  const answered = chooserAnswered(page);

  await page.getByRole('button', { name: 'Begin the journey' }).click();

  expect((await saved).status()).toBe(HTTP_OK);
  const flags = await answered;
  expect(flags.status()).toBe(HTTP_OK);
  expect(await flags.json()).toMatchObject({
    has_seen_welcome: true,
    screen_chooser_pending: false,
  });
  await expect(page.getByRole('button', { name: HABITS_MENU })).toBeVisible();

  // Cold start with the server's answer held back: the shell must open on the
  // device's copy of the choices, never on the Journal.
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let readsHeld = 0;
  await page.route('**/depth-preferences', async (route: Route) => {
    if (route.request().method() !== 'GET') return route.continue();
    readsHeld += 1;
    await held;
    return route.continue();
  });

  await page.reload();

  await expect(page.getByRole('button', { name: HABITS_MENU })).toBeVisible();
  expect(readsHeld).toBeGreaterThan(0);
  await expect(page.getByRole('button', { name: JOURNAL_MENU })).toHaveCount(0);
  await expect(page.getByTestId('welcome-screen')).toHaveCount(0);
  await page.screenshot({ path: join(artifacts, 'cold-start.png'), animations: 'disabled' });
  // Let the server answer: it agrees with the copy, so the shell stays put.
  const reconciled = page.waitForResponse(
    (response) =>
      response.request().method() === 'GET' &&
      new URL(response.url()).pathname === '/depth-preferences',
  );
  release();
  expect(await (await reconciled).json()).toMatchObject(chosen);
  await expect(page.getByRole('button', { name: HABITS_MENU })).toBeVisible();
  await expect(page.getByRole('button', { name: JOURNAL_MENU })).toHaveCount(0);
});
