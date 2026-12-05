import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { expect, test, type Locator, type Page } from '@playwright/test';

import {
  backendUrl,
  bearer,
  reachReturnEligibility,
  readReturnState,
  signUp,
  tokenFor,
} from './journalHabitsBrowserSupport';

/**
 * The Return's daily sit (#3951): twenty minutes of loving-kindness on this
 * week's focus, from the active arc's card to a sit the server has noted.
 *
 * Jest pins the modal against a faked engine clock and a mocked hook, and the
 * backend suites pin `POST /metta-return/arc/sit` with an in-process client.
 * Neither knows whether the card's Begin, the shared Practice timer and the
 * route meet on a real account: that the sit the browser times is the one the
 * server files on today, and that the card then says so. That stitch is what
 * this spec is for.
 *
 * Twenty real minutes is no test, so the page runs on Playwright's clock. It is
 * installed well behind real time, held still once the sit opens, and run
 * forward through the sit by the test alone, so readouts are exact and the
 * `ended_at` the browser sends never lands in the server's future (the route
 * refuses a sit that ends beyond its clock-skew allowance).
 *
 * The arc is begun over the wire: beginning a Return from the Journal entry is
 * its own journey (`journal-return-offer.browser.e2e.test.ts`). Every arrange
 * is read back before the browser leans on it.
 *
 * The sit is taken from the Journal landing, where a running Return's card
 * stands in the greeting hero's place (#3971): the same dark card, greeting
 * and all, naming the Return where the hero names the stage.
 */

const SIT_MINUTES = 20;
const MINUTE_MS = 60_000;
/**
 * How far ahead of the page's clock to pause it. `pauseAt` refuses a target in
 * the past, and the installed clock keeps running in real time between reading
 * it and pausing it, so a target only a millisecond ahead lost that race on a
 * loaded CI runner. A minute is past any stall between two awaited calls; the
 * sit has not started yet, and its readout counts from Start, so the jump
 * changes nothing asserted.
 */
const PAUSE_AHEAD_MS = MINUTE_MS;
/**
 * How far behind real time the page's clock starts: past the pause-ahead, the
 * sit and the server's skew allowance, so the sit never ends in its future.
 */
const CLOCK_LEAD_MS = (SIT_MINUTES + 10) * MINUTE_MS + PAUSE_AHEAD_MS;
const CREATED = 201;
const OK = 200;
const SIT_ROUTE = '/metta-return/arc/sit';
const PHONE = { width: 390, height: 844 };
/** The journal's reading measure (`journalLayout.pageMaxWidth`), which the sit never exceeds. */
const READING_MEASURE = 680;

const artifacts = join(process.cwd(), 'e2e/artifacts/return-3951');

/**
 * Sign up on a clock that starts behind real time, reach the Return, begin an
 * arc, and land on the Journal, whose hero is now the Return's card.
 */
async function beginAnArc(page: Page, prefix: string): Promise<string> {
  await page.clock.install({ time: Date.now() - CLOCK_LEAD_MS });
  const email = await signUp(page, prefix);
  const token = await tokenFor(page.request, email);
  await reachReturnEligibility(page.request, token, email);
  const started = await page.request.post(`${backendUrl()}/metta-return/arc`, {
    headers: bearer(token),
  });
  expect(started.status()).toBe(CREATED);
  const arc = (await readReturnState(page.request, token)).arc;
  expect(arc).toEqual(expect.objectContaining({ week: 1, focus: 'self', last_sat_on: null }));
  await page.reload();
  await expect(page.getByTestId('return-arc-card')).toBeVisible();
  await expect(page.getByTestId('journal-hero')).toHaveCount(0);
  return token;
}

/**
 * Stop the page's clock, so the sit's time moves only when the test moves it.
 * The installed clock otherwise keeps running in real time, and a readout
 * asserted to the second would race it.
 */
async function holdTheClock(page: Page): Promise<void> {
  const now = await page.evaluate(() => Date.now());
  await page.clock.pauseAt(now + PAUSE_AHEAD_MS);
}

/** The open sit, scoped so a Practice control elsewhere on the page can never answer. */
function sit(page: Page): Locator {
  return page.getByTestId('metta-session-container');
}

async function shoot(target: Locator, name: string): Promise<void> {
  mkdirSync(artifacts, { recursive: true });
  await target.screenshot({ path: join(artifacts, name), animations: 'disabled' });
}

test("a full sit is timed, noted on today, and the card says today's sit is done", async ({
  page,
}) => {
  const token = await beginAnArc(page, 'return-sit');
  const card = page.getByTestId('return-arc-card');
  await expect(card).toBeVisible();
  // One card: the greeting, and the Return named where the stage would be.
  await expect(card.getByRole('heading')).toHaveText(/^Good (morning|afternoon|evening)$/);
  await expect(card.getByText('The Return · Week 1 of 5', { exact: true })).toBeVisible();
  await expect(card.getByText('Coming home to steady ground')).toBeVisible();
  await expect(page.getByTestId('return-arc-sat-today')).toHaveCount(0);
  await expect(page.getByTestId('return-arc-begin-session')).toHaveText('Sit today');
  await shoot(card, 'card-not-yet-sat-1280.png');

  await page.getByTestId('return-arc-begin-session').click();
  const opening = sit(page);
  await expect(opening.getByTestId('metta-sit-timer')).toHaveText('20:00');
  await expect(opening.getByText('Week 1')).toBeVisible();
  await expect(opening.getByText('Coming home to steady ground')).toBeVisible();
  // Week 1 turns toward yourself, so no one else is asked for.
  await expect(opening.getByTestId('metta-sit-hold-prompt')).toHaveCount(0);
  // The week's practice (#3962): who to send metta to, how to sit, and what
  // to do when someone else comes to mind — read before the bell.
  await expect(opening.getByTestId('metta-sit-whom')).toContainText(
    'Yourself, and only yourself, all week',
  );
  await expect(opening.getByTestId('metta-sit-steps')).toContainText("Don't force the feeling.");
  await expect(opening.getByTestId('metta-sit-come-to-mind')).toContainText(
    'Then all beings, and go back to yourself.',
  );
  await shoot(opening, 'sit-opening-1280.png');
  // On wide web the framing holds to the reading measure rather than the window.
  const wide = await opening.boundingBox();
  if (wide === null) throw new Error('the sit did not render');
  expect(wide.width).toBeLessThanOrEqual(READING_MEASURE);

  await holdTheClock(page);
  await opening.getByTestId('ritual-start').click();
  await page.clock.runFor('01:00');
  await expect(opening.getByTestId('metta-sit-timer')).toHaveText('19:00');
  await expect(opening.getByText('May I be safe.')).toBeVisible();
  await expect(opening.getByText('May I live with ease.')).toBeVisible();
  // Once begun, the guide folds away and one line keeps the refinement at hand.
  await expect(opening.getByTestId('metta-sit-whom')).toHaveCount(0);
  await expect(opening.getByTestId('metta-sit-come-to-mind-reminder')).toHaveText(
    'Someone came to mind? Offer them a round, then go back to yourself.',
  );
  await shoot(opening, 'sit-running-1280.png');

  const noted = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' && new URL(response.url()).pathname === SIT_ROUTE,
  );
  // Jump to the sit's last second, then play it out. The engine reads the
  // clock on each tick, so the jump keeps the window exact, while playing all
  // 19 minutes tick by tick (11,400 renders) ran the test into its timeout.
  await page.clock.fastForward('18:59');
  await page.clock.runFor('00:01');
  const response = await noted;
  expect(response.status()).toBe(OK);
  const body = response.request().postDataJSON() as { started_at: string; ended_at: string };
  const sat = Date.parse(body.ended_at) - Date.parse(body.started_at);
  expect(sat).toBe(SIT_MINUTES * MINUTE_MS);
  await expect(opening.getByText("Today's sit is noted.")).toBeVisible();
  await shoot(opening, 'sit-complete-1280.png');
  await page.clock.resume();

  await opening.getByTestId('metta-session-close').click();
  await expect(page.getByTestId('return-arc-sat-today')).toHaveText("✓Today's sit is done");
  await expect(page.getByTestId('return-arc-begin-session')).toHaveText('Sit again');
  await shoot(card, 'card-sat-today-1280.png');

  // The server filed the sit, on the day the card says.
  const arc = (await readReturnState(page.request, token)).arc;
  expect(arc?.last_sat_on).toMatch(/^\d{4}-\d{2}-\d{2}$/);

  await page.setViewportSize(PHONE);
  await card.scrollIntoViewIfNeeded();
  await shoot(card, 'card-sat-today-390.png');
  await page.getByTestId('return-arc-begin-session').click();
  await expect(sit(page).getByTestId('metta-sit-timer')).toHaveText('20:00');
  await shoot(sit(page), 'sit-opening-390.png');
  // The whole sit fits a phone: nothing spills past the viewport's sides.
  const box = await sit(page).boundingBox();
  if (box === null) throw new Error('the sit did not render');
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(PHONE.width);
});

test('closing a sit early notes nothing, and the next opening starts fresh', async ({ page }) => {
  const token = await beginAnArc(page, 'return-sit-early');
  const sitPosts: string[] = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === SIT_ROUTE) {
      sitPosts.push(request.url());
    }
  });

  await page.getByTestId('return-arc-begin-session').click();
  await holdTheClock(page);
  await sit(page).getByTestId('ritual-start').click();
  // A jump, not a tick-by-tick run: the engine reads the clock on each tick.
  await page.clock.fastForward('12:00');
  await expect(sit(page).getByTestId('metta-sit-timer')).toHaveText('08:00');
  await sit(page).getByTestId('metta-session-close').click();
  await expect(sit(page)).toHaveCount(0);
  // Past where the sit would have ended: a closed sit must not finish on its own.
  await page.clock.runFor('10:00');
  await page.clock.resume();

  await page.getByTestId('return-arc-begin-session').click();
  await expect(sit(page).getByTestId('metta-sit-timer')).toHaveText('20:00');
  expect(sitPosts).toEqual([]);
  expect((await readReturnState(page.request, token)).arc?.last_sat_on).toBeNull();
  await expect(page.getByTestId('return-arc-sat-today')).toHaveCount(0);
});
