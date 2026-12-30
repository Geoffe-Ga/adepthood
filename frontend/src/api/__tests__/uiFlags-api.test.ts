/* eslint-env jest */
/* global describe, test, expect, beforeEach, jest */
import { ApiError, ApiValidationError, uiFlags } from '../index';
import type { UiFlags } from '../index';

const mockFetch = jest.fn() as jest.Mock;
global.fetch = mockFetch;

jest.mock('@/config', () => ({ API_BASE_URL: 'http://test' }));

function jsonResponse(data: unknown, status = 200) {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(data),
  });
}

const ALL_SEEN: UiFlags = {
  has_seen_welcome: true,
  energy_scaffolding_archived: false,
  screen_chooser_pending: false,
  course_last_stage: null,
  writing_session_habit_id: null,
};

const LINKED_HABIT_ID = 42;

beforeEach(() => {
  mockFetch.mockReset();
});

describe('uiFlags.get', () => {
  test.each([1, 10, null])('reads saved course Frequency %s', async (stage) => {
    mockFetch.mockReturnValueOnce(jsonResponse({ ...ALL_SEEN, course_last_stage: stage }));
    expect((await uiFlags.get('tok')).course_last_stage).toBe(stage);
  });

  test.each([0, 11, 1.5])('refuses impossible course Frequency %s', async (stage) => {
    mockFetch.mockReturnValueOnce(jsonResponse({ ...ALL_SEEN, course_last_stage: stage }));
    await expect(uiFlags.get('tok')).rejects.toBeInstanceOf(ApiValidationError);
  });

  test('GETs /ui-flags (no trailing slash) with the bearer token and returns the parsed body', async () => {
    mockFetch.mockReturnValueOnce(jsonResponse(ALL_SEEN));
    const result = await uiFlags.get('tok');

    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe('http://test/ui-flags');
    expect(init.method ?? 'GET').toBe('GET');
    expect(init.headers.Authorization).toBe('Bearer tok');
    expect(result.has_seen_welcome).toBe(true);
    expect(result.energy_scaffolding_archived).toBe(false);
  });

  test('surfaces a 401 as an ApiError', async () => {
    mockFetch.mockReturnValueOnce(jsonResponse({ detail: 'unauthorized' }, 401));
    const err = await uiFlags.get('bad-tok').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(401);
  });

  test('rejects a malformed payload (non-boolean field) with ApiValidationError', async () => {
    mockFetch.mockReturnValueOnce(
      jsonResponse({
        has_seen_welcome: 'yes',
        energy_scaffolding_archived: false,
        screen_chooser_pending: false,
      }),
    );
    await expect(uiFlags.get('tok')).rejects.toBeInstanceOf(ApiValidationError);
  });

  test('strips unknown keys from the response', async () => {
    mockFetch.mockReturnValueOnce(
      jsonResponse({
        has_seen_welcome: true,
        energy_scaffolding_archived: false,
        screen_chooser_pending: false,
        unexpected_field: 'should be stripped',
      }),
    );
    const result = await uiFlags.get('tok');
    expect(result).toEqual(ALL_SEEN);
    expect((result as Record<string, unknown>).unexpected_field).toBeUndefined();
  });
});

describe('uiFlags screen_chooser_pending (#4047 follow-up)', () => {
  test('reads a chooser still owed to an older account through as true', async () => {
    mockFetch.mockReturnValueOnce(jsonResponse({ ...ALL_SEEN, screen_chooser_pending: true }));
    expect((await uiFlags.get('tok')).screen_chooser_pending).toBe(true);
  });

  test('a server that predates the flag owes no chooser', async () => {
    const legacy = Object.fromEntries(
      Object.entries(ALL_SEEN).filter(([key]) => key !== 'screen_chooser_pending'),
    );
    mockFetch.mockReturnValueOnce(jsonResponse(legacy));
    expect((await uiFlags.get('tok')).screen_chooser_pending).toBe(false);
  });
});

describe('uiFlags writing_session_habit_id', () => {
  test('a legacy payload defaults its missing reading position and habit link to null', async () => {
    mockFetch.mockReturnValueOnce(
      jsonResponse({ has_seen_welcome: true, energy_scaffolding_archived: false }),
    );
    const result = await uiFlags.get('tok');
    expect(result.writing_session_habit_id).toBeNull();
    expect(result.course_last_stage).toBeNull();
  });

  test('a linked habit id parses through as a number', async () => {
    mockFetch.mockReturnValueOnce(
      jsonResponse({
        has_seen_welcome: true,
        energy_scaffolding_archived: false,
        screen_chooser_pending: false,
        course_last_stage: null,
        writing_session_habit_id: LINKED_HABIT_ID,
      }),
    );
    const result = await uiFlags.get('tok');
    expect(result.writing_session_habit_id).toBe(LINKED_HABIT_ID);
  });

  test.each([['42'], [-1], [0], [1.5]])(
    'rejects a link that no habit id can be (%p) with ApiValidationError',
    async (bad) => {
      mockFetch.mockReturnValueOnce(
        jsonResponse({
          has_seen_welcome: true,
          energy_scaffolding_archived: false,
          screen_chooser_pending: false,
          course_last_stage: null,
          writing_session_habit_id: bad,
        }),
      );
      await expect(uiFlags.get('tok')).rejects.toBeInstanceOf(ApiValidationError);
    },
  );

  test('update sends an explicit null verbatim, which is how the link is cleared', async () => {
    mockFetch.mockReturnValueOnce(jsonResponse(ALL_SEEN));
    await uiFlags.update({ writing_session_habit_id: null }, 'tok');
    const [, init] = mockFetch.mock.calls[0];
    expect(JSON.parse(init.body)).toEqual({ writing_session_habit_id: null });
  });
});

describe('uiFlags.update', () => {
  test('PATCHes /ui-flags with the partial body verbatim and returns the full echo', async () => {
    const fullResponse: UiFlags = {
      has_seen_welcome: true,
      energy_scaffolding_archived: false,
      screen_chooser_pending: false,
      course_last_stage: null,
      writing_session_habit_id: null,
    };
    mockFetch.mockReturnValueOnce(jsonResponse(fullResponse));

    const result = await uiFlags.update({ has_seen_welcome: true }, 'tok');

    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe('http://test/ui-flags');
    expect(init.method).toBe('PATCH');
    expect(JSON.parse(init.body)).toEqual({ has_seen_welcome: true });
    expect(result.has_seen_welcome).toBe(true);
    expect(result.energy_scaffolding_archived).toBe(false);
  });

  test('surfaces a 422 (empty body rejection) as an ApiError', async () => {
    mockFetch.mockReturnValueOnce(jsonResponse({ detail: 'unprocessable_entity' }, 422));
    await expect(uiFlags.update({}, 'tok')).rejects.toMatchObject({
      name: 'ApiError',
      status: 422,
    });
  });
});
