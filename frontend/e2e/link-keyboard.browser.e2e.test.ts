import { expect, test, type Locator, type Page } from '@playwright/test';

import {
  backendUrl,
  frontendUrl,
  pressEnter,
  signUp,
  tokenFor,
} from './journalHabitsBrowserSupport';

/** #3477: a link that takes keyboard focus also answers Enter, on a phone and at a desk. */
const WIDTHS = [390, 1280] as const;
/** Long enough for the reset form to open; the server never sees it. */
const RESET_TOKEN = 'e'.repeat(48);

/** A link out of the app opens its own tab; the destination is stubbed, never fetched. */
async function opensTab(page: Page, link: Locator): Promise<void> {
  const href = await link.getAttribute('href');
  if (href === null) throw new Error('the link is not a real anchor');
  await page
    .context()
    .route(href.split('#')[0]!, (route) =>
      route.fulfill({ contentType: 'text/html', body: '<p>Stubbed destination</p>' }),
    );
  const opened = page.waitForEvent('popup');
  await pressEnter(link);
  const destination = await opened;
  await expect(destination).toHaveURL(href);
  await destination.close();
}

for (const width of WIDTHS) {
  test(`every sign-in link opens with Enter at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    // The stack keeps the screens behind this one mounted, so only what is on
    // screen counts: a second log-in screen would otherwise be two buttons.
    const shown = (testId: string) => page.getByTestId(testId).filter({ visible: true });
    const link = (name: string) =>
      page.getByRole('link', { name, exact: true }).filter({ visible: true });
    await page.goto(`${frontendUrl()}/get-started`);
    // A trial click waits for the fresh page to settle and presses nothing.
    await link('Go to log-in screen').click({ trial: true });
    await pressEnter(link('Go to log-in screen'));
    await expect(shown('login-submit')).toBeVisible();
    await pressEnter(link('Forgot password'));
    await expect(shown('forgot-submit')).toBeVisible();
    await pressEnter(link('Back to log in'));
    await expect(shown('login-submit')).toBeVisible();
    await pressEnter(link('Go to sign-up screen'));
    await expect(shown('signup-submit')).toBeVisible();
    await opensTab(page, shown('signup-license-help'));
    await pressEnter(link('Go to log-in screen'));
    await expect(shown('login-submit')).toBeVisible();

    // A reset link from an email opens the app here, with nothing behind it.
    await page.goto(`${frontendUrl()}/reset-password?token=${RESET_TOKEN}`);
    await expect(shown('reset-submit')).toBeVisible();
    await link('Back to log in').click({ trial: true });
    await pressEnter(link('Back to log in'));
    await expect(shown('login-submit')).toBeVisible();
  });

  test(`the settings links open with Enter at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await signUp(page, `link-keys-settings-${width}`);
    await page.goto(`${frontendUrl()}/api-key-settings`);
    await opensTab(page, page.getByTestId('get-key-link-openai'));
    await pressEnter(page.getByTestId('open-timezone-settings'));
    await expect(page.getByTestId('timezone-settings-screen')).toBeVisible();
    await pressEnter(page.getByRole('link', { name: 'Go back' }));
    await expect(page.getByTestId('timezone-settings-screen')).toHaveCount(0);

    await page.goto(`${frontendUrl()}/settings`);
    await page.getByTestId('settings-row-program-start').click();
    const programStart = page.getByTestId('program-start-settings-screen');
    await expect(programStart).toBeVisible();
    await pressEnter(programStart.getByRole('link', { name: 'Go back' }));
    await expect(programStart).toHaveCount(0);

    await page.getByTestId('settings-row-vault').click();
    await page.getByTestId('vault-advanced-toggle').click();
    await opensTab(page, page.getByTestId('vault-advanced-learn-more'));
  });

  test(`a highlighted passage opens its note with Enter at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    const email = await signUp(page, `link-keys-passage-${width}`);
    const headers = { Authorization: `Bearer ${await tokenFor(page.request, email)}` };
    const created = await page.request.post(`${backendUrl()}/journal/`, {
      headers,
      data: { title: 'River light', message: 'I walked beside the river and it was enough.' },
    });
    const { id } = (await created.json()) as { id: number };
    const pass = await page.request.post(`${backendUrl()}/journal/${id}/resonance`, { headers });
    const [note] = ((await pass.json()) as { marginalia: { id: number }[] }).marginalia;
    await page.request.patch(`${backendUrl()}/journal/${id}`, {
      headers,
      data: { status: 'finished' },
    });
    await page.reload();
    await page.getByText('River light').first().click();
    await pressEnter(page.getByTestId(`highlight-${note!.id}`));
    await expect(page.getByTestId('essay-close')).toBeVisible();
  });
}
