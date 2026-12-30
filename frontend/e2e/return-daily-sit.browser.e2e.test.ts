import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { expect, test, type Locator, type Page } from '@playwright/test';

import {
  backendUrl,
  bearer,
  isoDaysAgo,
  reachReturnEligibility,
  readReturnState,
  setProgramAnchorDaysAgo,
  signUp,
  tokenFor,
} from './journalHabitsBrowserSupport';

/**
 * The Return's daily sit (#3951), played where practices play (#3973): from
 * the Journal card's "Sit today" to the Practice tab, where this week's metta
 * stands in for the person's own practice, through twenty minutes the server
 * notes on today, and back to a card that says so.
 *
 * Jest pins the player against a faked engine clock and a mocked hook, and the
 * backend suites pin `POST /metta-return/arc/sit` with an in-process client.
 * Neither knows whether the card's button, the Practice tab, the shared timer
 * and the route meet on a real account: that the sit the browser times is the
 * one the server files on today, that the week's details are where any
 * practice's are, and that the card then says the day's sit is done. That
 * stitch is what this spec is for.
 *
 * Twenty real minutes is no test, so the page runs on Playwright's clock. It is
 * installed well behind real time, held still once the sit opens, and run
 * forward through the sit by the test alone, so readouts are exact and the
 * `ended_at` the browser sends never lands in the server's future (the route
 * refuses a sit that ends beyond its clock-skew allowance).
 *
 * A sit is the person's practice for the day, so it also fills the week's
 * practices (#4157) and logs to the habit linked to the practice the metta
 * stands in for (#4158). One arm links a habit first and follows the sit into
 * both records.
 *
 * The arc is begun over the wire: beginning a Return from the Journal entry is
 * its own journey (`journal-return-offer.browser.e2e.test.ts`). Every arrange
 * is read back before the browser leans on it.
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

const artifacts = join(process.cwd(), 'e2e/artifacts/return-3973');

/**
 * Sign up on a clock that starts behind real time, reach the Return, begin an
 * arc, and land on the Journal, whose hero is now the Return's card.
 */
async function beginAnArc(page: Page, prefix: string): Promise<{ token: string; email: string }> {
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
  return { token, email };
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

/** The Return's player on the Practice tab, scoped so no other surface can answer. */
function player(page: Page): Locator {
  return page.getByTestId('return-practice-player');
}

/** From the Journal card's "Sit today" to the week's practice on the Practice tab. */
async function sitToday(page: Page): Promise<Locator> {
  await page.getByTestId('return-arc-card').getByTestId('return-arc-begin-session').click();
  const sit = player(page);
  await expect(sit).toBeVisible();
  // The tab arrives through its threshold fade; let it settle on the umber ground.
  await expect(page.getByTestId('practice-ground-fade')).toHaveCSS('opacity', '0');
  return sit;
}

/** Back to the Journal through the Practice drawer, as a person would. */
async function backToJournal(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Open Practice menu' }).click();
  await page.getByRole('dialog').getByTestId('drawer-nav-Journal').click();
  await expect(page.getByTestId('return-arc-card')).toBeVisible();
}

async function shoot(target: Locator | Page, name: string): Promise<void> {
  mkdirSync(artifacts, { recursive: true });
  await target.screenshot({ path: join(artifacts, name), animations: 'disabled' });
}

test('a full sit on the Practice tab is timed, noted on today, and the card says so', async ({
  page,
}) => {
  const { token } = await beginAnArc(page, 'return-sit');
  const card = page.getByTestId('return-arc-card');
  await expect(card.getByText('The Return · Week 1 of 5', { exact: true })).toBeVisible();
  await expect(page.getByTestId('return-arc-sat-today')).toHaveCount(0);
  await expect(card.getByTestId('return-arc-begin-session')).toHaveText('Sit today');

  // The sit is the Practice tab's active practice now, not a modal over the card.
  const sit = await sitToday(page);
  await expect(page.getByTestId('metta-session-modal')).toHaveCount(0);
  await expect(sit.getByTestId('return-practice-position')).toHaveText('The Return · Week 1 of 5');
  await expect(sit.getByTestId('return-practice-name')).toHaveText('Metta for yourself');
  await expect(sit.getByTestId('meditation-time-remaining')).toHaveText('20:00');
  // Week 1 turns toward yourself, so no one else is asked for.
  await expect(sit.getByTestId('metta-sit-whom')).toContainText(
    'Yourself, and only yourself, all week',
  );
  await expect(sit.getByTestId('metta-sit-hold-prompt')).toHaveCount(0);
  // The person's own practice waits: no catalog switcher while the Return plays.
  await expect(page.getByTestId('practice-tab-switcher')).toHaveCount(0);
  await shoot(page, 'practice-opening-1280.png');

  await holdTheClock(page);
  await sit.getByTestId('ritual-start').click();
  await page.clock.runFor('01:00');
  await expect(sit.getByTestId('meditation-time-remaining')).toHaveText('19:00');
  await expect(sit.getByText('May I be safe.')).toBeVisible();
  await expect(sit.getByText('May I live with ease.')).toBeVisible();
  // Once begun, the guide folds away and one line keeps the refinement at hand.
  await expect(sit.getByTestId('metta-sit-whom')).toHaveCount(0);
  await expect(sit.getByTestId('metta-sit-come-to-mind-reminder')).toHaveText(
    'Someone came to mind? Offer them a round, then go back to yourself.',
  );
  await shoot(page, 'practice-running-1280.png');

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
  await expect(sit.getByText("Today's sit is noted.")).toBeVisible();
  await expect(sit.getByTestId('return-practice-sat-today')).toHaveText("✓Today's sit is done");
  await shoot(page, 'practice-complete-1280.png');
  await page.clock.resume();

  // Done sets the finished sit aside for a fresh one.
  await sit.getByTestId('return-practice-done').click();
  await expect(sit.getByTestId('meditation-time-remaining')).toHaveText('20:00');

  // The server filed the sit, on the day the card says.
  const arc = (await readReturnState(page.request, token)).arc;
  expect(arc?.last_sat_on).toMatch(/^\d{4}-\d{2}-\d{2}$/);

  await backToJournal(page);
  await expect(page.getByTestId('return-arc-sat-today')).toHaveText("✓Today's sit is done");
  await expect(card.getByTestId('return-arc-begin-session')).toHaveText('Sit again');
  await shoot(card, 'card-sat-today-1280.png');
});

for (const width of [1280, PHONE.width] as const) {
  test(`the week's instructions are in Practice details, as any practice's are, at ${String(width)}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: PHONE.height });
    await beginAnArc(page, `return-details-${String(width)}`);
    const sit = await sitToday(page);
    // The whole player fits: nothing spills past the viewport's sides.
    const box = await sit.boundingBox();
    if (box === null) throw new Error('the player did not render');
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
    await shoot(page, `practice-opening-${String(width)}.png`);

    await page.getByRole('button', { name: 'Open Practice menu' }).click();
    const drawer = page.getByRole('dialog');
    // Nothing that would change or log the person's own practice.
    await expect(drawer.getByTestId('practice-drawer-browse')).toHaveCount(0);
    await expect(drawer.getByTestId('practice-drawer-log')).toHaveCount(0);
    await drawer.getByTestId('practice-drawer-details').click();

    const details = page.getByTestId('return-practice-detail-screen');
    await expect(details).toBeVisible();
    await expect(details.getByTestId('practice-detail-name')).toHaveText('Metta for yourself');
    await expect(details.getByTestId('practice-detail-stage-badge')).toHaveText(
      'The Return · Week 1',
    );
    await expect(details.getByTestId('practice-detail-duration-badge')).toHaveText('20 min');
    await expect(details.getByTestId('practice-detail-description')).toContainText(
      'Yourself, and only yourself, all week',
    );
    await expect(details.getByTestId('practice-detail-instructions')).toContainText(
      "Don't force the feeling.",
    );
    await expect(details.getByTestId('practice-detail-instructions')).toContainText(
      'Then all beings, and go back to yourself.',
    );
    await shoot(page, `practice-details-${String(width)}.png`);
  });
}

test('cancelling a sit notes nothing, and the next one starts fresh', async ({ page }) => {
  const { token } = await beginAnArc(page, 'return-sit-early');
  const sitPosts: string[] = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === SIT_ROUTE) {
      sitPosts.push(request.url());
    }
  });

  const sit = await sitToday(page);
  await holdTheClock(page);
  await sit.getByTestId('ritual-start').click();
  // A jump, not a tick-by-tick run: the engine reads the clock on each tick.
  await page.clock.fastForward('12:00');
  await expect(sit.getByTestId('meditation-time-remaining')).toHaveText('08:00');
  await sit.getByTestId('ritual-cancel').click();
  await expect(sit.getByTestId('meditation-time-remaining')).toHaveText('20:00');
  // Past where the sit would have ended: a cancelled sit must not finish on its own.
  await page.clock.runFor('10:00');
  await page.clock.resume();

  await expect(sit.getByTestId('meditation-time-remaining')).toHaveText('20:00');
  await expect(sit.getByTestId('ritual-start')).toBeVisible();
  expect(sitPosts).toEqual([]);
  expect((await readReturnState(page.request, token)).arc?.last_sat_on).toBeNull();
  await backToJournal(page);
  await expect(page.getByTestId('return-arc-sat-today')).toHaveCount(0);
});

/** Orange, the first stage a Return opens at. */
const RETURN_STAGE = 5;
/**
 * Well inside that stage's 21 days (84 to 104). `reachReturnEligibility` lands on
 * its first day, and the page's clock runs behind real time, so just after
 * midnight the page would still read the stage before.
 */
const MID_RETURN_STAGE_DAYS = 94;

/** Adopt a practice for the current stage and link a habit that counts sessions to it. */
async function linkSessionHabit(page: Page, token: string): Promise<number> {
  const headers = bearer(token);
  const catalog = await page.request.get(
    `${backendUrl()}/practices/?stage_number=${String(RETURN_STAGE)}`,
    { headers },
  );
  expect(catalog.status()).toBe(OK);
  const [practice] = (await catalog.json()) as Array<{ id: number }>;
  if (practice === undefined) throw new Error('no seeded practice for the Return stage');
  const adopted = await page.request.post(`${backendUrl()}/user-practices/`, {
    headers,
    data: { practice_id: practice.id, stage_number: RETURN_STAGE },
  });
  expect(adopted.ok(), await adopted.text()).toBe(true);
  const habit = await page.request.post(`${backendUrl()}/habits/`, {
    headers,
    data: {
      name: 'Morning sit',
      icon: '★',
      energy_cost: 2,
      energy_return: 4,
      start_date: isoDaysAgo(2),
      revealed: true,
      goals: {
        target_unit: 'sessions',
        frequency: 1,
        frequency_unit: 'per_day',
        low: 1,
        clear: 1,
        stretch: 1,
      },
    },
  });
  expect(habit.ok(), await habit.text()).toBe(true);
  const habitId = ((await habit.json()) as { id: number }).id;
  const adoptionId = ((await adopted.json()) as { id: number }).id;
  const linked = await page.request.patch(
    `${backendUrl()}/user-practices/${String(adoptionId)}/habit`,
    { headers, data: { habit_id: habitId } },
  );
  expect(linked.ok(), await linked.text()).toBe(true);
  return habitId;
}

/** Every week's practice count, oldest first, as the weekly bar reads it. */
async function weeklyCounts(page: Page, token: string): Promise<number[]> {
  const response = await page.request.get(`${backendUrl()}/practice-sessions/insights`, {
    headers: bearer(token),
  });
  expect(response.status()).toBe(OK);
  const body = (await response.json()) as { weekly_counts: Array<{ count: number }> };
  return body.weekly_counts.map((week) => week.count);
}

const total = (counts: number[]): number => counts.reduce((sum, count) => sum + count, 0);

test('a noted sit fills the week and marks off the habit linked to the practice', async ({
  page,
}) => {
  const { token, email } = await beginAnArc(page, 'return-sit-habit');
  setProgramAnchorDaysAgo(email, MID_RETURN_STAGE_DAYS);
  const habitId = await linkSessionHabit(page, token);
  await page.reload();
  expect(total(await weeklyCounts(page, token))).toBe(0);

  const sit = await sitToday(page);
  await expect(page.getByTestId('practice-linked-habit')).toContainText('Morning sit');
  await expect(sit.getByTestId('week-count-text')).toHaveText('0 of 4');

  await holdTheClock(page);
  await sit.getByTestId('ritual-start').click();
  const logged = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname === '/goal_completions/',
  );
  await page.clock.fastForward('19:59');
  await page.clock.runFor('00:01');
  await expect(sit.getByText("Today's sit is noted.")).toBeVisible();
  await page.clock.resume();

  const log = await logged;
  expect(log.ok(), await log.text()).toBe(true);
  expect(log.request().postDataJSON()).toMatchObject({ completed_units: 1 });
  await expect(page.getByText('Logged a session to Morning sit', { exact: true })).toBeVisible();
  const read = await page.request.get(`${backendUrl()}/habits/${String(habitId)}`, {
    headers: bearer(token),
  });
  expect(read.status()).toBe(OK);
  const habit = (await read.json()) as {
    goals: Array<{ completions?: Array<{ completed_units: number | null }> }>;
  };
  const units = habit.goals
    .flatMap((goal) => goal.completions ?? [])
    .map((completion) => completion.completed_units ?? 0);
  expect(total(units)).toBe(1);

  // Summed over the weeks, so a sit that ends just before the week turns still counts once.
  const counts = await weeklyCounts(page, token);
  expect(total(counts)).toBe(1);
  await expect(sit.getByTestId('week-count-text')).toHaveText(`${String(counts.at(-1))} of 4`);
  await shoot(page, 'practice-sit-counted-1280.png');
});
