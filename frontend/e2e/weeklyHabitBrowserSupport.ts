/**
 * Browser-lane support for the weekly-cadence journeys (#3071): a habit held
 * three times a week, and the goal sheet a person logs it through.
 */
import { expect, type APIRequestContext, type Locator, type Page } from '@playwright/test';

import { readHabit, type HabitRead } from './dayBoundaryBrowserSupport';
import { backendUrl, bearer, nextDayKey } from './journalHabitsBrowserSupport';

const COMPLETIONS_PATH = '/goal_completions/';
/** Any past day: these journeys are about the week's logs, not when the habit began. */
const HABIT_START_DATE = '2026-01-01';
const DAYS_IN_WEEK = 7;
/** The sheet's backdrop, tapped clear of the sheet itself. */
const BACKDROP_CORNER = { x: 4, y: 4 };

export const TIMES_A_WEEK = 3;

/** One tier's target for each of the three, in sessions a time. */
export interface TierTargets {
  low: number;
  clear: number;
  stretch: number;
}

/** Lay an open habit held `TIMES_A_WEEK` times a week, counted in sessions. */
export async function seedWeeklyHabit(
  request: APIRequestContext,
  token: string,
  name: string,
  targets: TierTargets,
): Promise<HabitRead> {
  const created = await request.post(`${backendUrl()}/habits/`, {
    headers: bearer(token),
    data: {
      name,
      icon: '★',
      energy_cost: 2,
      energy_return: 4,
      start_date: HABIT_START_DATE,
      revealed: true,
      goals: {
        target_unit: 'sessions',
        frequency: TIMES_A_WEEK,
        frequency_unit: 'per_week',
        ...targets,
      },
    },
  });
  expect(created.ok(), `seeding ${name} failed: ${await created.text()}`).toBe(true);
  return readHabit(request, token, ((await created.json()) as { id: number }).id);
}

/** `count` days on from `dayKey`, by calendar day. */
export function daysAfter(dayKey: string, count: number): string {
  return Array.from({ length: count }).reduce<string>((day) => nextDayKey(day), dayKey);
}

/** The Monday `weeksBack` ISO weeks before the week holding `dayKey`. */
export function mondayBefore(dayKey: string, weeksBack: number): string {
  const day = new Date(`${dayKey}T00:00:00Z`);
  // getUTCDay counts from Sunday; an ISO week starts on Monday.
  const sinceMonday = (day.getUTCDay() + DAYS_IN_WEEK - 1) % DAYS_IN_WEEK;
  day.setUTCDate(day.getUTCDate() - sinceMonday - weeksBack * DAYS_IN_WEEK);
  return day.toISOString().slice(0, dayKey.length);
}

export function habitTile(page: Page, name: string): Locator {
  return page.getByTestId('habit-tile').filter({ hasText: name });
}

/** What the server answers a check-in with, and what the page sent to earn it. */
export interface LoggedSession {
  completedOn: string | undefined;
  streak: number;
}

/**
 * Log one session through the habit's goal sheet, for today or -- one step back
 * on the sheet's own day picker -- for yesterday.
 */
export async function logSession(
  page: Page,
  name: string,
  day: 'today' | 'yesterday' = 'today',
): Promise<LoggedSession> {
  await habitTile(page, name).getByText(name).click();
  const label = page.getByTestId('log-date-label');
  await expect(label).toHaveText('Today');
  if (day === 'yesterday') {
    await page.getByRole('button', { name: 'Log an earlier day' }).click();
    await expect(label).toHaveText('Yesterday');
  }
  const [response] = await Promise.all([
    page.waitForResponse(
      (candidate) =>
        candidate.request().method() === 'POST' &&
        new URL(candidate.url()).pathname === COMPLETIONS_PATH,
    ),
    page.getByRole('button', { name: 'Log Units' }).click(),
  ]);
  expect(response.ok(), `the session was refused: ${await response.text()}`).toBe(true);
  const backdrop = page.getByTestId('goal-modal-backdrop');
  await backdrop.click({ position: BACKDROP_CORNER });
  await expect(backdrop).toHaveCount(0);
  const sent = response.request().postDataJSON() as { completed_on?: string };
  const { streak } = (await response.json()) as { streak: number };
  return { completedOn: sent.completed_on, streak };
}
