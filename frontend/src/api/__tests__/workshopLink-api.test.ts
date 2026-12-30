/* eslint-env jest */
/* global describe, test, expect, beforeEach, jest */
import { ApiValidationError, workshopLink } from '../index';

/**
 * The client half of Habit Goblin's switch (#4186). A server from before the
 * switch sends no ``habits``, and that has to read as "nothing to offer" rather
 * than fail the whole answer and take the Workshop account row with it.
 */

const mockFetch = jest.fn() as jest.Mock;
global.fetch = mockFetch;

jest.mock('@/config', () => ({ API_BASE_URL: 'http://test' }));

const LINKED = { available: true, linked: true, sign_in: null };

function answers(data: unknown, status = 200): void {
  mockFetch.mockResolvedValueOnce({ ok: true, status, json: () => Promise.resolve(data) });
}

beforeEach(() => {
  mockFetch.mockReset();
});

describe('workshopLink.read', () => {
  test('carries what the server says about Habit Goblin', async () => {
    answers({ ...LINKED, habits: { available: true, allowed: false } });
    expect((await workshopLink.read('tok')).habits).toEqual({ available: true, allowed: false });
  });

  test('accepts an answer from a server that has no such switch', async () => {
    answers(LINKED);
    expect(await workshopLink.read('tok')).toEqual(LINKED);
  });

  test('refuses a permission that is not a plain yes or no', async () => {
    answers({ ...LINKED, habits: { available: true, allowed: 'yes' } });
    const failure = await workshopLink.read('tok').catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ApiValidationError);
  });
});

describe('changing whether Habit Goblin may use the habits', () => {
  test.each([
    ['allowHabits', 'PUT'],
    ['stopHabits', 'DELETE'],
  ] as const)('%s sends a %s for the account whose token it was given', async (change, method) => {
    answers(undefined, 204);
    await workshopLink[change]('tok');
    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe('http://test/auth/workshop-link/habits');
    expect(init.method).toBe(method);
    expect(init.headers.Authorization).toBe('Bearer tok');
  });
});
