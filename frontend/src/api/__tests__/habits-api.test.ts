/* eslint-env jest */
/* global describe, test, expect, beforeEach, jest */
import {
  habits,
  habitGoblin,
  goalCompletions,
  goals,
  ApiError,
  IDEMPOTENCY_KEY_HEADER,
  idempotencyKey,
} from '../index';

// Mock global fetch
const mockFetch = jest.fn() as jest.Mock;
global.fetch = mockFetch;

// Silence the API_BASE_URL import — just needs a string value
jest.mock('@/config', () => ({ API_BASE_URL: 'http://test' }));

beforeEach(() => {
  mockFetch.mockReset();
});

function jsonResponse(data: unknown, status = 200) {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(data),
  });
}

describe('habits API client', () => {
  test('habits.create sends POST with habit payload', async () => {
    const created = { id: 1, name: 'Water', icon: '💧' };
    mockFetch.mockReturnValueOnce(jsonResponse(created));

    const result = await habits.create(
      {
        name: 'Water',
        icon: '💧',
        start_date: '2024-01-01',
        energy_cost: 1,
        energy_return: 2,
      },
      'test-token',
    );

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockFetch.mock.calls[0];
    // Trailing slash matches the FastAPI route — see ``api/index.ts``.
    expect(url).toBe('http://test/habits/');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toMatchObject({ name: 'Water', icon: '💧' });
    expect(init.headers).toMatchObject({ Authorization: 'Bearer test-token' });
    expect(result).toEqual(created);
  });

  test('habits.update sends PUT with habit payload', async () => {
    const updated = { id: 1, name: 'Water Updated', icon: '💧' };
    mockFetch.mockReturnValueOnce(jsonResponse(updated));

    const result = await habits.update(
      1,
      {
        name: 'Water Updated',
        icon: '💧',
        start_date: '2024-01-01',
        energy_cost: 1,
        energy_return: 2,
      },
      'test-token',
    );

    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe('http://test/habits/1');
    expect(init.method).toBe('PUT');
    expect(result).toEqual(updated);
  });

  test('habits.delete sends DELETE request', async () => {
    mockFetch.mockReturnValueOnce(
      Promise.resolve({ ok: true, status: 204, json: () => Promise.resolve(null) }),
    );

    await habits.delete(1, 'test-token');

    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe('http://test/habits/1');
    expect(init.method).toBe('DELETE');
  });
});

describe('Habit Goblin proxy client', () => {
  test('keeps the authoritative record id across list and lifecycle transition', async () => {
    mockFetch
      .mockReturnValueOnce(jsonResponse([{ id: 'habit-1', name: 'Morning walk', state: 'active' }]))
      .mockReturnValueOnce(
        jsonResponse({
          changed: true,
          habit: { id: 'habit-1', name: 'Morning walk', state: 'paused' },
        }),
      );

    const listed = await habitGoblin.listHabits('test-token');
    const first = listed[0];
    expect(first).toBeDefined();
    if (first === undefined) throw new Error('authoritative habit missing');
    await habitGoblin.transitionHabit(
      String(first.id),
      'pause',
      '2026-12-11T12:14:00.000Z',
      'test-token',
    );

    expect(mockFetch.mock.calls[0][0]).toBe('http://test/habit-goblin/habits');
    const [url, init] = mockFetch.mock.calls[1];
    expect(url).toBe('http://test/habit-goblin/habits/habit-1/transitions/pause');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ occurred_at: '2026-12-11T12:14:00.000Z' });
  });

  test('replays an event with the queue operation id as Idempotency-Key', async () => {
    mockFetch.mockReturnValueOnce(jsonResponse({ id: 'event-1' }, 201));

    await habitGoblin.createEvent(
      'habit-1',
      { kind: 'completed', observed_at: '2026-12-11T11:29:00Z' },
      'operation-1',
      'test-token',
    );

    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe('http://test/habit-goblin/habits/habit-1/events');
    expect(init.method).toBe('POST');
    expect(init.headers).toMatchObject({
      Authorization: 'Bearer test-token',
      [IDEMPOTENCY_KEY_HEADER]: 'operation-1',
    });
  });

  test('replays an optimistic delete with the same operation id and version', async () => {
    mockFetch.mockReturnValueOnce(jsonResponse({ deleted: true }));

    await habitGoblin.deleteReminder('habit-1', 'reminder-1', 3, 'operation-2', 'test-token');

    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe('http://test/habit-goblin/habits/habit-1/reminders/reminder-1');
    expect(init.method).toBe('DELETE');
    expect(JSON.parse(init.body)).toEqual({ expected_version: 3 });
    expect(init.headers[IDEMPOTENCY_KEY_HEADER]).toBe('operation-2');
  });
});

describe('goalCompletions API client', () => {
  test('goalCompletions.create sends POST with goal_id and did_complete', async () => {
    const result = { streak: 3, milestones: [], reason_code: 'streak_incremented', day_units: 4 };
    mockFetch.mockReturnValueOnce(jsonResponse(result));

    const response = await goalCompletions.create(
      { goal_id: 42, did_complete: true },
      { token: 'test-token' },
    );

    const [url, init] = mockFetch.mock.calls[0];
    // Trailing slash matches the FastAPI route — see ``api/index.ts``.
    expect(url).toBe('http://test/goal_completions/');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ goal_id: 42, did_complete: true });
    expect(response).toEqual(result);
  });

  test('goalCompletions.create forwards a signed completed_units delta', async () => {
    const result = { streak: 1, milestones: [], reason_code: 'units_adjusted', day_units: 5 };
    mockFetch.mockReturnValueOnce(jsonResponse(result));

    await goalCompletions.create({ goal_id: 42, did_complete: true, completed_units: -5 });

    const [, init] = mockFetch.mock.calls[0];
    expect(JSON.parse(init.body)).toEqual({
      goal_id: 42,
      did_complete: true,
      completed_units: -5,
    });
  });

  test('goalCompletions.create throws ApiError on failure', async () => {
    mockFetch.mockReturnValueOnce(
      Promise.resolve({
        ok: false,
        status: 404,
        json: () => Promise.resolve({ detail: 'goal_not_found' }),
      }),
    );

    await expect(goalCompletions.create({ goal_id: 999 }, { token: 'test-token' })).rejects.toThrow(
      ApiError,
    );
  });

  test('BUG-API-008: forwards an Idempotency-Key header when supplied', async () => {
    mockFetch.mockReturnValueOnce(
      jsonResponse({ streak: 1, milestones: [], reason_code: 'ok', day_units: 1 }),
    );

    await goalCompletions.create(
      { goal_id: 7, did_complete: true },
      { idempotencyKey: 'log-unit:7:2026-05-10' },
    );

    const [, init] = mockFetch.mock.calls[0];
    expect(init.headers[IDEMPOTENCY_KEY_HEADER]).toBe('log-unit:7:2026-05-10');
  });

  test('makes an accumulating signed delta retryable with its server-backed operation key', async () => {
    mockFetch.mockReturnValueOnce(
      jsonResponse({ streak: 1, milestones: [], reason_code: 'units_adjusted', day_units: 2 }),
    );

    await goalCompletions.create(
      { goal_id: 7, did_complete: true, completed_units: 2 },
      { idempotencyKey: 'log-unit:7:2026-05-10' },
    );

    const [, init] = mockFetch.mock.calls[0];
    expect(init.headers[IDEMPOTENCY_KEY_HEADER]).toBe('log-unit:7:2026-05-10');
  });
});

describe('idempotencyKey helper (BUG-API-008)', () => {
  test('formats intent + parts with colon delimiter', () => {
    expect(idempotencyKey('log-unit', 42, '2026-05-10')).toBe('log-unit:42:2026-05-10');
  });

  test('returns intent alone when no parts are supplied', () => {
    expect(idempotencyKey('reset-streak')).toBe('reset-streak');
  });

  test('rejects an empty intent so callers cannot mint a deduplicating-on-nothing key', () => {
    expect(() => idempotencyKey('')).toThrow(/non-empty/);
  });
});

describe('goals API client', () => {
  test('goals.update sends PUT to /goals/{id} with the editor payload', async () => {
    const updated = {
      id: 7,
      habit_id: 1,
      title: 'Drink 8 glasses',
      tier: 'clear',
      target: 16,
      target_unit: 'glasses',
      frequency: 1,
      frequency_unit: 'per_day',
      is_additive: true,
    };
    mockFetch.mockReturnValueOnce(jsonResponse(updated));

    const result = await goals.update(
      7,
      {
        title: 'Drink 8 glasses',
        tier: 'clear',
        target: 16,
        target_unit: 'glasses',
        frequency: 1,
        frequency_unit: 'per_day',
        is_additive: true,
      },
      'test-token',
    );

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe('http://test/goals/7');
    expect(init.method).toBe('PUT');
    expect(JSON.parse(init.body)).toMatchObject({ target: 16, target_unit: 'glasses' });
    expect(init.headers).toMatchObject({ Authorization: 'Bearer test-token' });
    expect(result).toEqual(updated);
  });

  test('goals.update throws ApiError when the goal does not exist', async () => {
    mockFetch.mockReturnValueOnce(
      Promise.resolve({
        ok: false,
        status: 404,
        json: () => Promise.resolve({ detail: 'goal_not_found' }),
      }),
    );

    await expect(
      goals.update(
        999,
        {
          title: 'X',
          tier: 'clear',
          target: 1,
          target_unit: 'units',
          frequency: 1,
          frequency_unit: 'per_day',
          is_additive: true,
        },
        'test-token',
      ),
    ).rejects.toThrow(ApiError);
  });
});
