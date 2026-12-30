import { expect, test, type APIRequestContext, type Page } from '@playwright/test';

import {
  backendUrl,
  bearer,
  isoDaysAgo,
  openHabits,
  sessionFor,
  setProgramAnchorDaysAgo,
  signUp,
} from './journalHabitsBrowserSupport';
import { habitTile, logSession } from './weeklyHabitBrowserSupport';

/**
 * #3071: an invitation to a new habit can be declined, and stays declined.
 *
 * The program opens a habit when its stage arrives. Setting it aside again is
 * the person's answer, and the calendar must not ask twice: not on a reload, not
 * when a later stage arrives. What the calendar owes the person after a decline
 * is only the next habit, and what they already keep is never touched. Taking
 * the declined habit up later is theirs too, one tap away.
 *
 * Boundaries are literals, so a reshaped schedule fails here instead of moving
 * the oracle with it: Beige and Purple are three-week windows, so Purple opens
 * on day 21 and Red on day 42. The rewind lands on a window's first day and runs
 * before the read, so a midnight crossing can only add a day.
 */

const BEIGE_HABIT = 'Dawn sit';
const PURPLE_HABIT = 'Cold water';
const RED_HABIT = 'Evening walk';
const PURPLE_OPENS_DAY = 21;
const RED_OPENS_DAY = 42;
const HABITS_PATH = '/habits/';
/** The server buckets days in the account's zone; pin it so the seeded dates agree. */
const PINNED_ZONE = 'UTC';

test.use({ timezoneId: PINNED_ZONE });

/** Lay a locked habit on `stage`'s ring, `inDays` from now, as onboarding would. */
async function layHabit(
  request: APIRequestContext,
  token: string,
  name: string,
  stage: string,
  inDays: number,
): Promise<number> {
  const response = await request.post(`${backendUrl()}${HABITS_PATH}`, {
    headers: bearer(token),
    data: {
      name,
      icon: '★',
      start_date: isoDaysAgo(-inDays),
      energy_cost: 2,
      energy_return: 4,
      stage,
      revealed: false,
    },
  });
  expect(response.ok(), `laying ${name} failed with ${response.status()}`).toBe(true);
  return ((await response.json()) as { id: number }).id;
}

/** Load Habits again, and wait on the list read the reveal runs inside. */
async function reloadHabits(page: Page): Promise<void> {
  const listRead = page.waitForResponse(
    (response) =>
      response.request().method() === 'GET' &&
      new URL(response.url()).pathname === HABITS_PATH &&
      response.ok(),
  );
  await page.reload();
  await listRead;
  await expect(page.getByTestId('habits-list')).toBeVisible();
}

const locked = (page: Page, name: string) =>
  page.getByTestId('habits-list').getByLabel(`${name} locked`);

async function expectOpen(page: Page, name: string): Promise<void> {
  await expect(habitTile(page, name)).toBeVisible();
  await expect(locked(page, name)).toHaveCount(0);
}

/** Every check-in the server holds for a habit, across its tiers. */
async function checkInsOf(page: Page, token: string, habitId: number): Promise<number> {
  const response = await page.request.get(`${backendUrl()}${HABITS_PATH}${habitId}`, {
    headers: bearer(token),
  });
  expect(response.ok()).toBe(true);
  const { goals } = (await response.json()) as { goals: Array<{ completions?: unknown[] }> };
  return goals.flatMap((goal) => goal.completions ?? []).length;
}

test('a declined habit stays quiet while the next one still arrives, and can be taken up later', async ({
  page,
}, info) => {
  const email = await signUp(page, 'habit-invitation-decline');
  const { token, timezone } = await sessionFor(page.request, email);
  expect(timezone, 'the account did not take the pinned zone').toBe(PINNED_ZONE);
  const beige = await layHabit(page.request, token, BEIGE_HABIT, 'Beige', 0);
  const purple = await layHabit(page.request, token, PURPLE_HABIT, 'Purple', PURPLE_OPENS_DAY);

  // --- Accept: the first ring is open, and the person keeps it today. ---
  await page.reload();
  await openHabits(page);
  await expectOpen(page, BEIGE_HABIT);
  await expect(locked(page, PURPLE_HABIT)).toBeVisible();
  await logSession(page, BEIGE_HABIT);

  // --- Three weeks on Purple opens, and the person sets it aside. ---
  setProgramAnchorDaysAgo(email, PURPLE_OPENS_DAY);
  await reloadHabits(page);
  await expectOpen(page, PURPLE_HABIT);
  await page.getByRole('button', { name: 'Open Habits menu' }).click();
  const [setAside] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.request().method() === 'PUT' &&
        new URL(response.url()).pathname === `${HABITS_PATH}${purple}`,
    ),
    page
      .getByRole('dialog')
      .getByRole('button', { name: 'Lock Unstarted Habits', exact: true })
      .click(),
  ]);
  expect(setAside.ok(), 'setting the habit aside was refused').toBe(true);
  await expect(locked(page, PURPLE_HABIT)).toBeVisible();
  await expectOpen(page, BEIGE_HABIT);

  // The stage that invited it is still the open one, and does not ask again.
  await reloadHabits(page);
  await expect(locked(page, PURPLE_HABIT)).toBeVisible();

  // --- Three weeks more: the next habit arrives, the declined one does not. ---
  await layHabit(page.request, token, RED_HABIT, 'Red', RED_OPENS_DAY - PURPLE_OPENS_DAY);
  await reloadHabits(page);
  await expect(locked(page, RED_HABIT)).toBeVisible();
  setProgramAnchorDaysAgo(email, RED_OPENS_DAY);
  await reloadHabits(page);
  await expectOpen(page, RED_HABIT);
  await expect(locked(page, PURPLE_HABIT)).toBeVisible();
  await expectOpen(page, BEIGE_HABIT);
  await page.screenshot({ path: info.outputPath('declined-stays-quiet.png') });

  // Nobody logged anything on the person's behalf along the way.
  expect(await checkInsOf(page, token, beige)).toBe(1);
  expect(await checkInsOf(page, token, purple)).toBe(0);

  // --- Taking it up after all is the person's own tap, and it holds. ---
  await locked(page, PURPLE_HABIT).click();
  const [takenUp] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.request().method() === 'PUT' &&
        new URL(response.url()).pathname === `${HABITS_PATH}${purple}`,
    ),
    page.getByTestId('unlock-habit-confirm-button').click(),
  ]);
  expect(takenUp.ok(), 'taking the habit up was refused').toBe(true);
  await reloadHabits(page);
  await expectOpen(page, PURPLE_HABIT);
});
