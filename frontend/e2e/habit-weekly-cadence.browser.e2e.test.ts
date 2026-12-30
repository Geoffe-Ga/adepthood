import { expect, test, type Page, type Response } from '@playwright/test';

import {
  openHabits,
  seedHabit,
  signUp,
  tokenFor,
  backendUrl,
  bearer,
} from './journalHabitsBrowserSupport';
import { habitTile } from './weeklyHabitBrowserSupport';

/**
 * #3071 / #2814: a person makes a daily habit a three-times-a-week one.
 *
 * The number can be kept with Save, with Return, or by leaving the field, and
 * on the web those events overlap: pressing Save also blurs the input. However
 * it is kept, one request goes out and every tier moves together, on screen and
 * on the server. A tier's own target is a different door (`PUT /goals/{id}`),
 * and must leave the cadence alone.
 */

const HABIT = 'Lifting';
const TIERS = ['low', 'clear', 'stretch'] as const;
const NEW_CLEAR_TARGET = 4;
/** How long a second request would need to show itself after the first was answered. */
const SETTLE_MS = 750;

interface GoalRow {
  tier: string;
  target: number;
  frequency: number;
  frequency_unit: string;
}

async function goalsOf(page: Page, token: string, habitId: number): Promise<GoalRow[]> {
  const response = await page.request.get(`${backendUrl()}/habits/${habitId}`, {
    headers: bearer(token),
  });
  expect(response.ok(), 'reading the habit back failed').toBe(true);
  return ((await response.json()) as { goals: GoalRow[] }).goals;
}

const isPut = (response: Response, path: RegExp): boolean =>
  response.request().method() === 'PUT' && path.test(new URL(response.url()).pathname);

test('a weekly cadence is kept once, for every tier, however the number is saved', async ({
  page,
}, info) => {
  const token = await tokenFor(page.request, await signUp(page, 'habit-weekly-cadence'));
  const habitId = await seedHabit(page.request, token, HABIT, undefined, true);
  await page.reload();
  await openHabits(page);
  await habitTile(page, HABIT).getByText(HABIT).click();
  await page.getByTestId('goal-modal-edit-toggle').click();
  const editor = page.getByTestId('goal-target-editor');

  const unitsPath = new RegExp(`^/habits/${habitId}/goals/units$`, 'u');
  let sent = 0;
  page.on('request', (request) => {
    if (request.method() === 'PUT' && unitsPath.test(new URL(request.url()).pathname)) sent += 1;
  });
  /** Do `keep`, and see exactly one batch reach the server, holding for every tier. */
  const expectOneBatch = async (
    keep: () => Promise<void>,
    cadence: Pick<GoalRow, 'frequency' | 'frequency_unit'>,
    words: string,
  ): Promise<void> => {
    sent = 0;
    const [answered] = await Promise.all([
      page.waitForResponse((response) => isPut(response, unitsPath)),
      keep(),
    ]);
    expect(answered.ok(), `the cadence was refused: ${await answered.text()}`).toBe(true);
    await page.waitForTimeout(SETTLE_MS);
    expect(sent, 'overlapping save events should collapse into one request').toBe(1);
    const goals = await goalsOf(page, token, habitId);
    expect(goals).toHaveLength(TIERS.length);
    for (const goal of goals) expect(goal).toMatchObject(cadence);
    // Said in plain words on every tier's row.
    await expect(editor.getByText(words)).toHaveCount(TIERS.length);
  };
  const typeCadence = async (times: string): Promise<void> => {
    await editor.getByTestId('goal-frequency-display').click();
    await editor.getByTestId('goal-frequency-input').fill(times);
  };

  await expectOneBatch(
    () => editor.getByTestId('goal-frequency-unit-per_week').click(),
    { frequency: 1, frequency_unit: 'per_week' },
    ', once a week',
  );
  await expectOneBatch(
    async () => {
      await typeCadence('3');
      await editor.getByRole('button', { name: 'Save cadence' }).click();
    },
    { frequency: 3, frequency_unit: 'per_week' },
    ', 3 times a week',
  );
  await page.screenshot({ path: info.outputPath('three-times-a-week.png') });
  await expectOneBatch(
    async () => {
      await typeCadence('5');
      await editor.getByTestId('goal-frequency-input').press('Enter');
    },
    { frequency: 5, frequency_unit: 'per_week' },
    ', 5 times a week',
  );
  await expectOneBatch(
    async () => {
      await typeCadence('3');
      await editor.getByTestId('goal-frequency-input').blur();
    },
    { frequency: 3, frequency_unit: 'per_week' },
    ', 3 times a week',
  );

  // One tier's target is its own edit, and the cadence stays what it was.
  await editor.getByTestId('goal-target-display-clear').click();
  await editor.getByTestId('goal-target-input-clear').fill(String(NEW_CLEAR_TARGET));
  const [answered] = await Promise.all([
    page.waitForResponse((response) => isPut(response, /^\/goals\/\d+$/u)),
    editor.getByTestId('goal-target-save-clear').click(),
  ]);
  expect(answered.ok(), `the target was refused: ${await answered.text()}`).toBe(true);

  // A fresh load shows the same thing, from the server.
  await page.reload();
  await habitTile(page, HABIT).getByText(HABIT).click();
  await page.getByTestId('goal-modal-edit-toggle').click();
  await expect(editor.getByText(', 3 times a week')).toHaveCount(TIERS.length);
  await expect(editor.getByTestId('goal-target-display-clear')).toHaveText(
    String(NEW_CLEAR_TARGET),
  );
  const clear = (await goalsOf(page, token, habitId)).find((goal) => goal.tier === 'clear');
  expect(clear).toMatchObject({ target: NEW_CLEAR_TARGET, frequency: 3 });
});
