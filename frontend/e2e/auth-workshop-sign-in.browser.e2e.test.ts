import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { expect, test, type Locator, type Page } from '@playwright/test';

import { backendUrl, bearer, frontendUrl, sessionFor, signUp } from './journalHabitsBrowserSupport';

/**
 * Signing in with a linked Workshop account (ADR 0016), with nobody signed in.
 *
 * Jest pins the button against mocks and the backend suite pins the exchange in
 * process. Neither can tell whether a real window, opened by a page that holds no
 * session, comes back to it with a code the server accepts, and whether the
 * account that opens is the one that made the link. The Workshop is the lane's
 * stand-in issuer (`backend/tests/support/clerk_stand_in.py`), which checks the
 * code, its secret and its return address and signs with a real key; it is not
 * Clerk. Like Clerk, it remembers who a browser was here as.
 */

const STORY_BUDGET_MS = 120_000;
const BUTTON = 'workshop-sign-in';
const ERROR = 'workshop-sign-in-error';
const LINK_ROW = 'settings-row-workshop';
const TOKEN_KEY = 'adepthood_auth_token'; // pragma: allowlist secret
const NOT_LINKED =
  'That Workshop account is not linked to Adepthood yet. Sign in the way you usually do, then link it in Settings.';
const VIEWPORTS = [
  { width: 390, height: 844 },
  { width: 1280, height: 800 },
] as const;

const artifacts = join(process.cwd(), 'e2e/artifacts/auth-workshop-sign-in');

async function shoot(page: Page, name: string): Promise<void> {
  mkdirSync(artifacts, { recursive: true });
  await page.screenshot({ path: join(artifacts, name), animations: 'disabled' });
}

/** Press ``opener`` and wait for the Workshop's window. */
async function openWorkshop(page: Page, opener: Locator): Promise<Page> {
  const [workshop] = await Promise.all([page.waitForEvent('popup'), opener.click()]);
  await expect(workshop.getByRole('heading')).toHaveText('Workshop stand-in');
  return workshop;
}

/** Press ``opener`` and answer the Workshop's window by its ``link``. */
async function answerWorkshop(page: Page, opener: Locator, link: string): Promise<void> {
  const workshop = await openWorkshop(page, opener);
  await Promise.all([
    workshop.waitForEvent('close'),
    workshop.getByRole('link', { name: link }).click(),
  ]);
}

/** Link the signed-in account to whoever this browser is at the Workshop. */
async function linkFromSettings(page: Page): Promise<void> {
  await page.goto(`${frontendUrl()}/settings`);
  const row = page.getByTestId(LINK_ROW);
  await answerWorkshop(page, row, 'Sign in');
  await expect(row).toContainText('Linked. You can sign in here with it too.');
}

async function logOut(page: Page): Promise<void> {
  await page.goto(`${frontendUrl()}/settings`);
  await page.getByTestId('settings-row-logout').click();
  await expect(page.getByTestId('get-started-scroll')).toBeVisible();
}

async function openLogIn(page: Page): Promise<Locator> {
  await page.goto(`${frontendUrl()}/login`);
  const button = page.getByTestId(BUTTON);
  await expect(button).toBeVisible();
  return button;
}

/** Whose account the token this browser holds opens, or null when it holds none. */
async function heldAccount(page: Page): Promise<number | null> {
  const token = await page.evaluate((key) => localStorage.getItem(key), TOKEN_KEY);
  if (token === null) return null;
  const answer = await page.request.get(`${backendUrl()}/auth/workshop-link`, {
    headers: bearer(token),
  });
  expect(answer.status()).toBe(200);
  return accountIn(token);
}

function accountIn(token: string): number {
  const claims = Buffer.from(token.split('.')[1] ?? '', 'base64url').toString();
  return Number((JSON.parse(claims) as { sub: string }).sub);
}

test('a linked person signs in with no password, and only into their own account', async ({
  page,
  browser,
}) => {
  test.setTimeout(STORY_BUDGET_MS);
  const email = await signUp(page, 'workshop-sign-in');
  const account = accountIn((await sessionFor(page.request, email)).token);
  await linkFromSettings(page);
  await logOut(page);

  // Turning back at the Workshop is a choice: nobody signed in, nothing said.
  const button = await openLogIn(page);
  await answerWorkshop(page, button, 'Cancel');
  await expect(button).toBeEnabled();
  await expect(page.getByTestId(ERROR)).toHaveCount(0);
  expect(await heldAccount(page)).toBeNull();

  await answerWorkshop(page, button, 'Sign in');
  await expect(page.getByRole('button', { name: 'Open Journal menu' })).toBeVisible();
  expect(await heldAccount(page)).toBe(account);

  // Somebody else, never linked, is told what to do and gets no account.
  const stranger = await (await browser.newContext()).newPage();
  await answerWorkshop(stranger, await openLogIn(stranger), 'Sign in');
  await expect(stranger.getByTestId(ERROR)).toHaveText(NOT_LINKED);
  expect(await heldAccount(stranger)).toBeNull();
  await stranger.context().close();
});

test('an answer that belongs to another attempt signs nobody in', async ({ page }) => {
  test.setTimeout(STORY_BUDGET_MS);
  await signUp(page, 'workshop-forged');
  await linkFromSettings(page);
  await logOut(page);
  const trades: string[] = [];
  page.on('request', (request) => {
    if (request.method() === 'POST') trades.push(new URL(request.url()).pathname);
  });

  // A real code for the right person, brought back under a state this page never made.
  const workshop = await openWorkshop(page, await openLogIn(page));
  const back = await workshop.getByRole('link', { name: 'Sign in' }).getAttribute('href');
  const forged = new URL(back ?? '');
  forged.searchParams.set('state', 'not-the-one');
  await Promise.all([
    workshop.waitForEvent('close'),
    workshop.goto(forged.toString()).catch(() => null),
  ]);

  await expect(page.getByTestId(ERROR)).toBeVisible();
  expect(trades).not.toContain('/auth/workshop-sign-in');
  expect(await heldAccount(page)).toBeNull();
});

test('after signing out everywhere it is the way back in, in place', async ({ page, browser }) => {
  test.setTimeout(STORY_BUDGET_MS);
  const email = await signUp(page, 'workshop-return');
  const account = accountIn((await sessionFor(page.request, email)).token);
  await linkFromSettings(page);
  const session = await page.context().storageState();
  const other = await (await browser.newContext({ storageState: session })).newPage();
  await other.goto(`${frontendUrl()}/settings`);
  await expect(other.getByTestId(LINK_ROW)).toBeVisible();

  await page.getByTestId('settings-row-sign-out-everywhere').click();
  await page.getByTestId('sign-out-everywhere-confirm-accept').click();
  await expect(page.getByTestId('get-started-scroll')).toBeVisible();

  // The other browser is asked to sign back in, over the screen it was on.
  await other.reload();
  await expect(other.getByTestId('reauth-email')).toBeVisible();
  await expect(other.getByTestId(BUTTON)).toBeVisible();
  for (const viewport of VIEWPORTS) {
    await other.setViewportSize(viewport);
    await expect(other.getByTestId('reauth-dismiss')).toBeInViewport({ ratio: 1 });
    await shoot(other, `sheet-${viewport.width}.png`);
  }
  await answerWorkshop(other, other.getByTestId(BUTTON), 'Sign in');
  await expect(other.getByTestId('reauth-email')).toHaveCount(0);
  await expect(other.getByTestId('settings-hub-screen')).toBeVisible();
  expect(await heldAccount(other)).toBe(account);
  await other.context().close();
});

for (const viewport of VIEWPORTS) {
  test(`the button sits with the others at ${viewport.width}px, refusal and all`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    const button = await openLogIn(page);
    await button.scrollIntoViewIfNeeded();
    const [own, submit] = await Promise.all([
      button.boundingBox(),
      page.getByTestId('login-submit').boundingBox(),
    ]);
    expect([own?.x, own?.width]).toEqual([submit?.x, submit?.width]);
    await shoot(page, `log-in-${viewport.width}.png`);

    await answerWorkshop(page, button, 'Sign in');
    const error = page.getByTestId(ERROR);
    await expect(error).toHaveText(NOT_LINKED);
    await error.scrollIntoViewIfNeeded();
    await expect(error).toBeInViewport({ ratio: 1 });
    await shoot(page, `not-linked-${viewport.width}.png`);

    // Nobody is offered it where a new account is made.
    await page.goto(`${frontendUrl()}/signup`);
    await expect(page.getByRole('button', { name: 'Create account' })).toBeVisible();
    await expect(page.getByTestId(BUTTON)).toHaveCount(0);
  });
}
