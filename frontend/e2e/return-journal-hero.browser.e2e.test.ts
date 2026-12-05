import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { expect, test, type Locator, type Page } from '@playwright/test';

import {
  backendUrl,
  bearer,
  openPrompts,
  reachReturnEligibility,
  readReturnState,
  signUp,
  tokenFor,
} from './journalHabitsBrowserSupport';

/**
 * The Return as the Journal's hero (#3971): while an arc runs, the landing's
 * dark showcase card is the Return's own card, greeting and all, naming the
 * Return where the hero names the stage.
 *
 * Jest pins which card the showcase picks and what the card says. Neither
 * knows whether a real account's running arc reaches the landing, whether the
 * card's actions move the server, or whether Prompts, which shows the same
 * card, agrees after a change made on the Journal. That stitch is this spec.
 *
 * The arc is begun over the wire: beginning a Return from the Journal entry is
 * its own journey (`journal-return-offer.browser.e2e.test.ts`), and so is the
 * day's sit (`return-daily-sit.browser.e2e.test.ts`).
 */

const CREATED = 201;
const PHONE = { width: 390, height: 844 };
const WIDTHS = [1280, PHONE.width] as const;
const PAUSE_ROUTE = '/metta-return/arc/pause';
const artifacts = join(process.cwd(), 'e2e/artifacts/return-3971');

/** Sign up, reach the Return, begin an arc, and land on the Journal. */
async function landInTheReturn(page: Page, prefix: string): Promise<string> {
  const email = await signUp(page, prefix);
  const token = await tokenFor(page.request, email);
  await reachReturnEligibility(page.request, token, email);
  const started = await page.request.post(`${backendUrl()}/metta-return/arc`, {
    headers: bearer(token),
  });
  expect(started.status()).toBe(CREATED);
  expect((await readReturnState(page.request, token)).arc).toEqual(
    expect.objectContaining({ week: 1, paused: false }),
  );
  await page.reload();
  return token;
}

/** The Return's card on Prompts; the Journal beneath carries its own. */
function cardOnPrompts(page: Page): Locator {
  return page
    .getByTestId('journal-notification-center')
    .filter({ visible: true })
    .getByTestId('return-arc-card');
}

async function shoot(page: Page, name: string): Promise<void> {
  mkdirSync(artifacts, { recursive: true });
  await page.screenshot({ path: join(artifacts, name), animations: 'disabled' });
}

for (const width of WIDTHS) {
  test(`a running Return is the Journal's hero, greeting and all, at ${String(width)}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: PHONE.height });
    await landInTheReturn(page, `return-hero-${String(width)}`);

    const card = page.getByTestId('return-arc-card');
    await expect(card).toBeVisible();
    await expect(page.getByTestId('journal-hero')).toHaveCount(0);
    await expect(card.getByText('Today', { exact: true })).toBeVisible();
    await expect(card.getByRole('heading')).toHaveText(/^Good (morning|afternoon|evening)$/);
    await expect(card.getByText('The Return · Week 1 of 5', { exact: true })).toBeVisible();
    await expect(card.getByText('Coming home to steady ground')).toBeVisible();
    await expect(card.getByTestId('return-week-segment-4')).toBeVisible();
    await expect(card.getByTestId('return-arc-begin-session')).toHaveText('Sit today');
    await expect(card.getByTestId('return-arc-pause')).toHaveText('Pause');
    await expect(card.getByTestId('return-arc-leave')).toHaveText('Set it down');
    // The hero's own place: above the stat tiles, and within the page's sides.
    const box = await card.boundingBox();
    const tiles = await page.getByTestId('journal-stat-tile-row').boundingBox();
    if (box === null || tiles === null)
      throw new Error('the card or the stat tiles did not render');
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
    expect(box.y + box.height).toBeLessThanOrEqual(tiles.y);
    await shoot(page, `journal-hero-${String(width)}.png`);

    await card.getByTestId('return-arc-position').click();
    await expect(page.getByTestId('map-scroll')).toBeVisible();
  });
}

test('pausing from the Journal hero rests the arc, and Prompts agrees', async ({ page }) => {
  const token = await landInTheReturn(page, 'return-hero-pause');
  const card = page.getByTestId('return-arc-card');
  const paused = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' && new URL(response.url()).pathname === PAUSE_ROUTE,
  );
  await card.getByTestId('return-arc-pause').click();
  expect((await paused).ok()).toBe(true);
  await expect(card.getByText('The Return · Week 1 of 5 · Paused', { exact: true })).toBeVisible();
  await expect(card.getByTestId('return-arc-resume')).toHaveText('Resume');
  expect((await readReturnState(page.request, token)).arc?.paused).toBe(true);
  await shoot(page, 'journal-hero-paused-1280.png');

  await openPrompts(page);
  const onPrompts = cardOnPrompts(page);
  await expect(onPrompts.getByText('The Return · Week 1 of 5 · Paused')).toBeVisible();
  await expect(onPrompts.getByTestId('return-arc-resume')).toBeVisible();
});
