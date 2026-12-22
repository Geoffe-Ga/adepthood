import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';

import { backendUrl, bearer, openHabits, signUp, tokenFor } from './journalHabitsBrowserSupport';

import type { ApiGoal, ApiHabitWithGoals } from '@/api';

/**
 * #3119: correcting a day that ran far beyond Stretch, with a real pointer.
 *
 * The bar stops stretching its scale before the three stars collapse into one
 * touch target, so each stays operable however far past Stretch the day went.
 * The unit tests pin that geometry as numbers; only a browser can say that the
 * star under the pointer is the one that answers, that a held press survives
 * its own re-renders until the server has the correction, and that a drag is
 * stopped by the Stretch star as drawn.
 */

const HABIT = 'Evening reading';
const TARGETS = { low: 10, clear: 20, stretch: 45 } as const;
/** Far enough beyond Stretch that an unbounded scale would put all three stars in one spot. */
const FAR_BEYOND_STRETCH = 500;
/** Phone width: the narrowest bar, so the hardest place to keep three stars apart. */
const PHONE = { width: 390, height: 844 };
const TIERS = ['low', 'clear', 'stretch'] as const;
type Tier = (typeof TIERS)[number];
/** Half a CSS pixel of rounding slack for a measured box. */
const SUB_PIXEL = 0.5;
/** Steps in a drag, so the pan responder sees movement rather than one jump. */
const DRAG_STEPS = 12;
/** Decimal places a painted fill has to match its star to (within 0.005 of the bar). */
const FILL_PRECISION = 2;

interface CheckInAnswer {
  day_units: number;
}

/** A revealed daily habit whose day already stands at `FAR_BEYOND_STRETCH`. */
async function seedBeyondStretch(request: APIRequestContext, token: string): Promise<number> {
  const headers = bearer(token);
  const created = await request.post(`${backendUrl()}/habits/`, {
    headers,
    data: {
      name: HABIT,
      icon: '📖',
      energy_cost: 1,
      energy_return: 4,
      start_date: '2026-01-01',
      revealed: true,
      goals: { target_unit: 'minutes', frequency: 1, frequency_unit: 'per_day', ...TARGETS },
    },
  });
  expect(created.ok(), `seeding the habit failed: ${await created.text()}`).toBe(true);
  const { id } = (await created.json()) as { id: number };
  const [goal] = await goalsOf(request, token, id);
  const logged = await request.post(`${backendUrl()}/goal_completions/`, {
    headers,
    data: { goal_id: goal!.id, completed_units: FAR_BEYOND_STRETCH },
  });
  expect(logged.ok(), `logging the day failed: ${await logged.text()}`).toBe(true);
  return id;
}

async function goalsOf(
  request: APIRequestContext,
  token: string,
  habitId: number,
): Promise<ApiGoal[]> {
  const response = await request.get(`${backendUrl()}/habits/${habitId}`, {
    headers: bearer(token),
  });
  expect(response.ok()).toBe(true);
  return ((await response.json()) as ApiHabitWithGoals).goals;
}

async function targetsOf(
  request: APIRequestContext,
  token: string,
  habitId: number,
): Promise<Record<Tier, number>> {
  const goals = await goalsOf(request, token, habitId);
  const targetOf = (tier: Tier): number => goals.find((goal) => goal.tier === tier)!.target;
  return { low: targetOf('low'), clear: targetOf('clear'), stretch: targetOf('stretch') };
}

async function arrive(page: Page): Promise<{ token: string; habitId: number; tile: Locator }> {
  await page.setViewportSize(PHONE);
  const token = await tokenFor(page.request, await signUp(page, 'habit-walk-back'));
  const habitId = await seedBeyondStretch(page.request, token);
  await page.reload();
  await openHabits(page);
  const tile = page.getByTestId('habit-tile').filter({ hasText: HABIT });
  await expect(tile).toBeVisible();
  return { token, habitId, tile };
}

interface Box {
  left: number;
  right: number;
  x: number;
  y: number;
}

async function boxOf(target: Locator): Promise<Box> {
  const box = await target.boundingBox();
  if (box === null) throw new Error('the star is not on screen');
  return {
    left: box.x,
    right: box.x + box.width,
    x: box.x + box.width / 2,
    y: box.y + box.height / 2,
  };
}

/** Left to right, no star overlaps the next, and each answers at its own centre. */
async function expectSeparateStars(scope: Locator, prefix: string): Promise<void> {
  const stars = TIERS.map((tier) => scope.getByTestId(`${prefix}-${tier}`));
  const boxes = await Promise.all(stars.map(boxOf));
  expect(boxes[0]!.right).toBeLessThanOrEqual(boxes[1]!.left + SUB_PIXEL);
  expect(boxes[1]!.right).toBeLessThanOrEqual(boxes[2]!.left + SUB_PIXEL);
  for (const [index, star] of stars.entries()) {
    const { x, y } = boxes[index]!;
    const answers = await star.evaluate(
      (node, point) => node.contains(document.elementFromPoint(point.x, point.y)),
      { x, y },
    );
    expect(answers, `${TIERS[index]} does not answer at its own centre`).toBe(true);
  }
}

/** How much of its bar the fill paints, from 0 to 1. */
const fillRatio = (fill: Locator): Promise<number> =>
  fill.evaluate(
    (node) =>
      node.getBoundingClientRect().width / node.parentElement!.getBoundingClientRect().width,
  );

/** Press and hold a star until the server has answered the correction, then let go. */
async function holdUntilLogged(page: Page, star: Locator): Promise<CheckInAnswer> {
  const { x, y } = await boxOf(star);
  const logged = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname === '/goal_completions/',
  );
  await page.mouse.move(x, y);
  await page.mouse.down();
  const response = await logged;
  await page.mouse.up();
  expect(response.ok(), 'the walk-back was refused').toBe(true);
  return (await response.json()) as CheckInAnswer;
}

test('a star held on the tile walks a day back from far beyond Stretch', async ({ page }, info) => {
  const { tile } = await arrive(page);

  await expectSeparateStars(tile, 'marker');
  await expect(tile.getByTestId('marker-low')).toHaveAccessibleDescription(
    'Hold to walk back to your Low Grit target.',
  );
  await expect(tile.getByTestId('marker-stretch')).toHaveAccessibleDescription(
    'Hold to walk back to your Stretch Goal target.',
  );
  await page.screenshot({ path: info.outputPath('tile-beyond-stretch.png') });

  const answer = await holdUntilLogged(page, tile.getByTestId('marker-stretch'));

  expect(answer.day_units).toBe(TARGETS.stretch);
  // The sweep ran down to where the star was drawn; now that the day stands
  // exactly at Stretch, the bar is full and the star is back at its end.
  await expect
    .poll(() => fillRatio(tile.getByTestId('progress-fill')))
    .toBeCloseTo(1, FILL_PRECISION);
  // The star left the held pointer, so the release lands on the tile: it ends
  // the hold, and must not open the goals.
  await expect(page.getByTestId('goal-modal-card')).toHaveCount(0);
  await page.screenshot({ path: info.outputPath('tile-walked-back.png') });
});

/** Drag a modal star as far right as the screen goes; returns where it stopped. */
async function dragFarRight(page: Page, star: Locator): Promise<Box> {
  const from = await boxOf(star);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(PHONE.width - 1, from.y, { steps: DRAG_STEPS });
  const stopped = await boxOf(star);
  await page.mouse.up();
  return stopped;
}

/** Say yes to the target a drop proposes, and wait for the server to take it. */
async function confirmTarget(page: Page, sentence: string): Promise<void> {
  await expect(page.getByTestId('goal-edit-confirm')).toContainText(sentence);
  const [saved] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.request().method() === 'PUT' &&
        /^\/goals\/\d+$/.test(new URL(response.url()).pathname),
    ),
    page.getByTestId('goal-edit-confirm-button').click(),
  ]);
  expect(saved.ok(), 'the new target was refused').toBe(true);
  await expect(page.getByTestId('goal-edit-confirm')).toHaveCount(0);
}

test('the goal modal keeps its tiers in order when a day ran far beyond Stretch', async ({
  page,
}, info) => {
  const { token, habitId, tile } = await arrive(page);
  await tile.getByText(HABIT).click();
  const card = page.getByTestId('goal-modal-card');
  await expect(card).toBeVisible();
  // The modal slides in; a trial click waits until the star has come to rest.
  await card.getByTestId('modal-marker-low').click({ trial: true });
  await expectSeparateStars(card, 'modal-marker');
  await page.screenshot({ path: info.outputPath('modal-beyond-stretch.png') });

  const star = (tier: Tier): Locator => card.getByTestId(`modal-marker-${tier}`);

  // Low is stopped short of Clear, and so of Stretch.
  const stretchAtFirst = await boxOf(star('stretch'));
  const low = await dragFarRight(page, star('low'));
  expect(low.x).toBeLessThan((await boxOf(star('clear'))).x);
  expect(low.x).toBeLessThan(stretchAtFirst.x);
  await confirmTarget(page, 'Set Low Grit to 15 minutes a day?');

  // Clear may reach Stretch, never pass it, though the bar runs on beyond.
  await expectSeparateStars(card, 'modal-marker');
  const stretch = await boxOf(star('stretch'));
  const clear = await dragFarRight(page, star('clear'));
  expect(clear.x).toBeLessThanOrEqual(stretch.x + SUB_PIXEL);
  await confirmTarget(page, 'Set Clear Goal to 45 minutes a day?');

  // Holding Low walks the day back to the target just set.
  const answer = await holdUntilLogged(page, star('low'));
  expect(answer.day_units).toBe(15);
  await expect
    .poll(() => fillRatio(card.getByTestId('modal-progress-fill')))
    .toBeCloseTo(15 / TARGETS.stretch, FILL_PRECISION);
  await page.screenshot({ path: info.outputPath('modal-walked-back.png') });

  // The reload comes back to Habits, where the page already was.
  await page.reload();
  await expect(tile).toBeVisible();
  expect(await targetsOf(page.request, token, habitId)).toEqual({
    low: 15,
    clear: TARGETS.stretch,
    stretch: TARGETS.stretch,
  });
  await tile.getByText(HABIT).click();
  await card.getByTestId('goal-modal-edit-toggle').click();
  for (const [name, target] of [
    ['Low Grit', 15],
    ['Clear Goal', 45],
    ['Stretch Goal', 45],
  ] as const) {
    await expect(
      card.getByRole('button', { name: `Edit ${name} target, currently ${target}` }),
    ).toBeVisible();
  }
});
