import { expect, test, type APIRequestContext, type Page } from '@playwright/test';

import {
  backendUrl,
  bearer,
  dayKeyIn,
  openHabits,
  sessionFor,
  signUp,
} from './journalHabitsBrowserSupport';
import {
  daysAfter,
  habitTile,
  logSession,
  mondayBefore,
  seedWeeklyHabit,
  TIMES_A_WEEK,
} from './weeklyHabitBrowserSupport';

/**
 * #3071 / #2814: a weekly habit's run is counted in weeks, and rest days never
 * break it.
 *
 * Two closed weeks reached Low Grit and no more, on three days each, so four
 * days of each went by without a log. This week has had one session: it is
 * still open, so the run stands at two. Completing the week makes it three. The
 * tile, the check-in answer, the habit list and the Story have to agree.
 *
 * This week's sessions are stamped "today" by the server, and three on one day
 * fill a week as well as three days do, so the journey does not care which
 * weekday it runs on. It does care that the week does not turn over under it,
 * so the account lives in whichever of two zones is hours from its own midnight.
 */

const HABIT = 'Lifting';
/** Low Grit is one session a time; Clear and Stretch are further than anybody got. */
const TARGETS = { low: 1, clear: 2, stretch: 3 };
const CLOSED_WEEKS = [2, 1];
const LOGGED_WEEKDAYS = [0, 2, 4];
const HOURS_FROM_MIDNIGHT = 3;
const HOURS_PER_DAY = 24;

/** UTC, unless its midnight is near; Tokyo is nine hours on, and then mid-morning. */
function zoneFarFromMidnight(now: Date): string {
  const hour = now.getUTCHours();
  const near = hour < HOURS_FROM_MIDNIGHT || hour >= HOURS_PER_DAY - HOURS_FROM_MIDNIGHT;
  return near ? 'Asia/Tokyo' : 'UTC';
}

const ZONE = zoneFarFromMidnight(new Date());

test.use({ timezoneId: ZONE });

/** Two closed weeks, each just at its Low Grit floor. */
async function seedClosedWeeks(
  request: APIRequestContext,
  token: string,
  goalId: number,
  today: string,
): Promise<void> {
  for (const weeksBack of CLOSED_WEEKS) {
    const monday = mondayBefore(today, weeksBack);
    for (const weekday of LOGGED_WEEKDAYS) {
      const logged = await request.post(`${backendUrl()}/goal_completions/`, {
        headers: bearer(token),
        data: { goal_id: goalId, completed_units: 1, completed_on: daysAfter(monday, weekday) },
      });
      expect(logged.ok(), `seeding a past week failed: ${await logged.text()}`).toBe(true);
    }
  }
}

/** The run as the habit list and the Story each report it. */
async function expectServerRun(
  page: Page,
  token: string,
  habitId: number,
  weeks: number,
): Promise<void> {
  const listed = await page.request.get(`${backendUrl()}/habits/`, { headers: bearer(token) });
  expect(listed.ok()).toBe(true);
  const rows = (await listed.json()) as Array<{ id: number; streak: number }>;
  expect(rows.find((row) => row.id === habitId)?.streak).toBe(weeks);
}

/** Open the Story from the tile, read its run in the person's words, and close it. */
async function expectStoryRun(page: Page, words: string): Promise<void> {
  await habitTile(page, HABIT).getByRole('button', { name: 'Story', exact: true }).click();
  const sheet = page.getByTestId('habit-story-sheet');
  await expect(sheet.getByTestId('habit-story-glance-current')).toContainText(words);
  await sheet.getByTestId('habit-story-close').click();
  await expect(sheet).toHaveCount(0);
}

test('a weekly run stands through rest days and grows when the week is kept', async ({
  page,
}, info) => {
  const email = await signUp(page, 'habit-weekly-streak');
  const { token, timezone } = await sessionFor(page.request, email);
  expect(timezone, 'the account did not take the chosen zone').toBe(ZONE);
  const habit = await seedWeeklyHabit(page.request, token, HABIT, TARGETS);
  const [goal] = habit.goals;
  if (goal === undefined) throw new Error('the seeded habit has no goals');
  await seedClosedWeeks(page.request, token, goal.id, dayKeyIn(new Date().toISOString(), ZONE));
  await page.reload();
  await openHabits(page);
  const tile = habitTile(page, HABIT);
  await expect(tile).toContainText('2-WEEK RUN');

  // One session in: the week is still open, so nothing is gained or lost.
  expect((await logSession(page, HABIT)).streak).toBe(2);
  await page.reload();
  await expect(tile).toContainText('2-WEEK RUN');
  await expectServerRun(page, token, habit.id, 2);
  await expectStoryRun(page, '2 weeks');
  await page.screenshot({ path: info.outputPath('two-week-run.png') });

  // The rest of the week reaches Low Grit, and the week joins the run.
  for (let session = 2; session < TIMES_A_WEEK; session += 1) {
    expect((await logSession(page, HABIT)).streak).toBe(2);
  }
  expect((await logSession(page, HABIT)).streak).toBe(3);
  await expect(tile).toContainText('3-WEEK RUN');
  await page.reload();
  await expect(tile).toContainText('3-WEEK RUN');
  await expectServerRun(page, token, habit.id, 3);
  await expectStoryRun(page, '3 weeks');
});
