import { expect, test } from '@playwright/test';

import { backendUrl, bearer, sessionFor, signUp } from './journalHabitsBrowserSupport';

const HABIT_NAME = 'Sunrise mobility experiment';

test('the Habits UI transitions the exact record owned by Habit Goblin', async ({ page }) => {
  const email = await signUp(page, 'habit-goblin-authoritative');
  const session = await sessionFor(page.request, email);
  const createdResponse = await page.request.post(`${backendUrl()}/habit-goblin/habits`, {
    headers: {
      ...bearer(session.token),
      'Idempotency-Key': 'browser-authoritative-habit-create',
    },
    data: {
      name: HABIT_NAME,
      start_date: '2026-12-11',
      smallest_completion_unit: 1,
      cadence: {
        target: 5,
        target_unit: 'minutes',
        frequency_unit: 'per_day',
        days_of_week: [],
      },
    },
  });
  expect(createdResponse.status()).toBe(201);
  const created = (await createdResponse.json()) as { id: string; state: string };
  expect(created.id).not.toBe('');
  expect(created.state).toBe('active');

  await page.getByRole('button', { name: 'Open Journal menu' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Habits', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Habit experiments' })).toBeVisible();
  const record = page.getByTestId(`habit-goblin-habit-${created.id}`);
  await expect(record).toContainText(HABIT_NAME);
  await expect(record).toContainText('active');

  const completion = page.waitForResponse((response) => {
    const path = new URL(response.url()).pathname;
    return (
      response.request().method() === 'POST' && path === `/habit-goblin/habits/${created.id}/events`
    );
  });
  await record.getByRole('button', { name: `Mark ${HABIT_NAME} done` }).click();
  expect((await completion).status()).toBe(201);

  const eventsResponse = await page.request.get(
    `${backendUrl()}/habit-goblin/habits/${created.id}/events`,
    { headers: bearer(session.token) },
  );
  expect(eventsResponse.status()).toBe(200);
  const events = (await eventsResponse.json()) as Array<{
    habit_id: string;
    kind: string;
    occurred_at: string;
  }>;
  expect(events).toEqual([
    expect.objectContaining({
      habit_id: created.id,
      kind: 'completion',
      occurred_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
    }),
  ]);

  const transition = page.waitForResponse((response) => {
    const path = new URL(response.url()).pathname;
    return (
      response.request().method() === 'POST' &&
      path === `/habit-goblin/habits/${created.id}/transitions/pause`
    );
  });
  await record.getByRole('button', { name: `Pause ${HABIT_NAME}` }).click();
  expect((await transition).status()).toBe(200);
  await expect(record).toContainText('paused');
  await expect(record.getByRole('button', { name: `Resume ${HABIT_NAME}` })).toBeVisible();

  const readResponse = await page.request.get(`${backendUrl()}/habit-goblin/habits/${created.id}`, {
    headers: bearer(session.token),
  });
  expect(readResponse.status()).toBe(200);
  const authoritative = (await readResponse.json()) as { id: string; state: string };
  expect(authoritative).toEqual(expect.objectContaining({ id: created.id, state: 'paused' }));
});
