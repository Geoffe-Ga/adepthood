import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { expect, test, type Page } from '@playwright/test';

import {
  backendUrl,
  bearer,
  frontendUrl,
  logIn,
  logInInPlace,
  reauthenticateInPlace,
  signUp,
  tokenFor,
} from './journalHabitsBrowserSupport';

/**
 * Settings › Session › Sign out everywhere, with two real browsers signed in to
 * one account and a third token held by nobody on screen.
 *
 * Jest pins the row against a mocked server and the backend suite pins the
 * refusal in process. Neither can tell whether pressing the button in one
 * browser ends the session in another. "Log out" just above it does not, which
 * is why this exists, so the spec shows that too.
 */

const OK = 200;
const UNAUTHORIZED = 401;
const STORY_BUDGET_MS = 120_000;
const LOG_OUT = 'settings-row-logout';
const ROW = 'settings-row-sign-out-everywhere';
const CONFIRM = 'sign-out-everywhere-confirm';
const VIEWPORTS = [
  { width: 390, height: 844 },
  { width: 1280, height: 800 },
] as const;

const artifacts = join(process.cwd(), 'e2e/artifacts/sign-out-everywhere');

async function shoot(page: Page, name: string): Promise<void> {
  mkdirSync(artifacts, { recursive: true });
  await page.screenshot({ path: join(artifacts, name), animations: 'disabled' });
}

/** What the server says to ``token`` now, read past every page. */
async function answerTo(page: Page, token: string): Promise<number> {
  const answer = await page.request.get(`${backendUrl()}/ui-flags`, { headers: bearer(token) });
  return answer.status();
}

async function openSession(page: Page): Promise<void> {
  await page.goto(`${frontendUrl()}/settings`);
  await page.getByTestId(ROW).scrollIntoViewIfNeeded();
  await expect(page.getByTestId(ROW)).toBeVisible();
}

test('one press ends the session here, in another browser, and for a token nobody can see', async ({
  page,
  browser,
}) => {
  test.setTimeout(STORY_BUDGET_MS);
  const email = await signUp(page, 'sign-out-everywhere');
  const elsewhere = await tokenFor(page.request, email);
  const other = await (await browser.newContext()).newPage();
  await logIn(other, email);

  // Logging out is this device only: the token held elsewhere still opens the account.
  await openSession(page);
  await page.getByTestId(LOG_OUT).click();
  await expect(page.getByTestId('get-started-scroll')).toBeVisible();
  expect(await answerTo(page, elsewhere)).toBe(OK);

  await logIn(page, email);
  await openSession(page);
  await page.getByTestId(ROW).click();
  await expect(page.getByTestId(`${CONFIRM}-card`).getByRole('heading')).toHaveText(
    'Sign out everywhere?',
  );
  await page.getByTestId(`${CONFIRM}-cancel`).click();
  await expect(page.getByTestId(`${CONFIRM}-card`)).toHaveCount(0);
  expect(await answerTo(page, elsewhere)).toBe(OK);

  await page.getByTestId(ROW).click();
  await page.getByTestId(`${CONFIRM}-accept`).click();

  // Signed out here, and not asked to "sign back in" over the top of it.
  await expect(page.getByTestId('get-started-scroll')).toBeVisible();
  await expect(page.getByTestId('reauth-email')).toHaveCount(0);
  expect(await answerTo(page, elsewhere)).toBe(UNAUTHORIZED);

  // The other browser finds out at its next request, and signing in there works.
  await other.reload();
  await expect(other.getByTestId('reauth-email')).toBeVisible();
  await reauthenticateInPlace(other, email);
  await page.goto(`${frontendUrl()}/login`);
  await logInInPlace(page, email);
  expect(await answerTo(page, elsewhere)).toBe(UNAUTHORIZED);
  await other.context().close();
});

for (const viewport of VIEWPORTS) {
  test(`the row and its question fit at ${viewport.width}px, and a refusal is said there`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await signUp(page, `sign-out-look-${viewport.width}`);
    await openSession(page);
    await page.getByTestId('settings-row-delete-account').scrollIntoViewIfNeeded();
    const [above, row] = await Promise.all([
      page.getByTestId(LOG_OUT).boundingBox(),
      page.getByTestId(ROW).boundingBox(),
    ]);
    expect(row?.x).toBe(above?.x);
    expect(row?.width).toBe(above?.width);
    await shoot(page, `session-${viewport.width}.png`);

    await page.getByTestId(ROW).click();
    const card = page.getByTestId(`${CONFIRM}-card`);
    await expect(card).toBeInViewport({ ratio: 1 });
    await shoot(page, `question-${viewport.width}.png`);

    await page.route(
      (url) => url.pathname === '/auth/sign-out-everywhere',
      (route) => route.fulfill({ status: 500, json: { detail: 'internal_error' } }),
    );
    await page.getByTestId(`${CONFIRM}-accept`).click();
    await expect(page.getByTestId(`${CONFIRM}-error`)).toBeVisible();
    await expect(card).toBeInViewport({ ratio: 1 });
    await shoot(page, `refused-${viewport.width}.png`);
    await page.unrouteAll();
    await page.getByTestId(`${CONFIRM}-cancel`).click();
    await expect(page.getByTestId(ROW)).toBeVisible();
  });
}
