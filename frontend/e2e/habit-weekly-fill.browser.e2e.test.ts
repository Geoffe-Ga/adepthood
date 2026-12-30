import { expect, test, type Page } from '@playwright/test';

import { completionsOf, readHabit } from './dayBoundaryBrowserSupport';
import { dayKeyIn, openHabits, sessionFor, signUp } from './journalHabitsBrowserSupport';
import {
  daysAfter,
  habitTile,
  logSession,
  mondayBefore,
  seedWeeklyHabit,
  TIMES_A_WEEK,
} from './weeklyHabitBrowserSupport';
import { instantAt } from './zonedClock';

/**
 * #3071 / #2814: a habit held three times a week fills over the week.
 *
 * A rest day leaves the bar where the week stands rather than emptying it, each
 * session adds a third, the third fills it, and the next Monday starts afresh.
 *
 * The journey lives in the last whole ISO week, on Playwright's clock: every
 * session is then a day the server accepts as a past one, and nothing depends on
 * which weekday the run falls on. Each day the page is loaded again, so the bar
 * is drawn from the server's rows and not from what the last tap left in memory.
 * A session is logged the day after, through the sheet's own day picker, because
 * "today" is stamped by the server's clock, which nothing here moves.
 */

const PINNED_ZONE = 'UTC';
const MIDDAY = '12:00';
const HABIT = 'Lifting';
const MONDAY = 0;
const TUESDAY = 1;
const WEDNESDAY = 2;
const THURSDAY = 3;
const FRIDAY = 4;
const SATURDAY = 5;
const NEXT_MONDAY = 7;
/** Decimal places a painted fill has to match (within 0.005 of the bar). */
const FILL_PRECISION = 2;
const KEPT = 'KEPT THIS WEEK';

test.use({ timezoneId: PINNED_ZONE });

/** The tile's bar, as painted, holds `sessions` thirds of the week. */
async function expectWeekAt(page: Page, sessions: number): Promise<void> {
  const fill = habitTile(page, HABIT).getByTestId('progress-fill');
  await expect
    .poll(() =>
      fill.evaluate(
        (node) =>
          node.getBoundingClientRect().width / node.parentElement!.getBoundingClientRect().width,
      ),
    )
    .toBeCloseTo(sessions / TIMES_A_WEEK, FILL_PRECISION);
}

test('a weekly habit fills over the week, keeps its rest days, and starts again on Monday', async ({
  page,
}, info) => {
  const monday = mondayBefore(dayKeyIn(new Date().toISOString(), PINNED_ZONE), 1);
  const middayOn = (weekday: number): Date =>
    instantAt(daysAfter(monday, weekday), MIDDAY, PINNED_ZONE);
  await page.clock.install({ time: middayOn(TUESDAY) });
  const email = await signUp(page, 'habit-weekly-fill');
  const { token, timezone } = await sessionFor(page.request, email);
  expect(timezone, 'the account did not take the pinned zone').toBe(PINNED_ZONE);
  const { id } = await seedWeeklyHabit(page.request, token, HABIT, {
    low: 1,
    clear: 1,
    stretch: 1,
  });

  await page.reload();
  await openHabits(page);
  await expectWeekAt(page, 0);

  /** Load Habits again at midday on `weekday`, as the person coming back that day would. */
  const arriveOn = async (weekday: number): Promise<void> => {
    await page.clock.setSystemTime(middayOn(weekday));
    await page.reload();
    await expect(habitTile(page, HABIT)).toBeVisible();
  };

  // Tuesday: Monday's session is noted, and today is a rest day.
  expect((await logSession(page, HABIT, 'yesterday')).completedOn).toBe(daysAfter(monday, MONDAY));
  await expectWeekAt(page, 1);
  await page.screenshot({ path: info.outputPath('one-of-three.png') });

  // Wednesday comes with nothing logged since: the week still holds one.
  await arriveOn(WEDNESDAY);
  await expectWeekAt(page, 1);

  await arriveOn(THURSDAY);
  expect((await logSession(page, HABIT, 'yesterday')).completedOn).toBe(
    daysAfter(monday, WEDNESDAY),
  );
  await expectWeekAt(page, 2);
  await expect(habitTile(page, HABIT)).not.toContainText(KEPT);

  await arriveOn(SATURDAY);
  expect((await logSession(page, HABIT, 'yesterday')).completedOn).toBe(daysAfter(monday, FRIDAY));
  await expectWeekAt(page, TIMES_A_WEEK);
  await expect(habitTile(page, HABIT)).toContainText(KEPT);
  await page.screenshot({ path: info.outputPath('week-kept.png') });

  // The next Monday is a new week, and the full one is still on the server.
  await arriveOn(NEXT_MONDAY);
  await expectWeekAt(page, 0);
  await expect(habitTile(page, HABIT)).not.toContainText(KEPT);
  const kept = completionsOf(await readHabit(page.request, token, id)).map((row) => row.local_day);
  expect(kept.sort()).toEqual(
    [MONDAY, WEDNESDAY, FRIDAY].map((weekday) => daysAfter(monday, weekday)),
  );
});
