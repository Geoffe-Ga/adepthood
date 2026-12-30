/* eslint-env jest */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import { act, renderHook } from '@testing-library/react-native';

import { TEST_TIMEZONE, note } from './resonanceTestKit';

import type { CompletionSuggestion, Marginalia, ResonanceResponse } from '@/api';
import { ApiError, ApiTimeoutError, REFLECTION_TIMEOUT_MS } from '@/api';

// A reflection the phone gave up on is delivered late (#3915, ADR 0012): the
// server keeps running a pass after the phone stops waiting, saves its notes
// and keeps the charge. The charge pays for notes the writer receives, so a
// timed-out pass reads the margin back straight away and says the reflection
// will appear there, instead of inviting a second pass.

const mockList = jest.fn() as jest.MockedFunction<
  (_id: number) => Promise<{ items: Marginalia[] }>
>;
const mockGenerate = jest.fn() as jest.MockedFunction<(_id: number) => Promise<ResonanceResponse>>;
const mockDetect = jest.fn() as jest.MockedFunction<
  (_id: number) => Promise<{ items: CompletionSuggestion[]; checked: boolean }>
>;

jest.mock('@/features/Habits/services/habitManager', () => ({
  habitManager: { loadHabits: () => Promise.resolve() },
}));

jest.mock('@/api', () => {
  const actual = jest.requireActual('@/api') as Record<string, unknown>;
  return {
    ...actual,
    resonance: {
      list: (...a: unknown[]) => (mockList as unknown as (...x: unknown[]) => unknown)(...a),
      generate: (...a: unknown[]) =>
        (mockGenerate as unknown as (...x: unknown[]) => unknown)(...a),
    },
    completionSuggestions: {
      list: () => Promise.resolve({ items: [] }),
      detect: (...a: unknown[]) => (mockDetect as unknown as (...x: unknown[]) => unknown)(...a),
    },
  };
});

const { useResonance, LATE_REFLECTION_MESSAGE } = require('../useResonance');

const ENTRY_ID = 42;

function timedOut(): ApiTimeoutError {
  return new ApiTimeoutError(`/journal/${ENTRY_ID}/resonance`, REFLECTION_TIMEOUT_MS);
}

async function runTimedOutPass(): Promise<{
  marginalia: Marginalia[];
  error: string | null;
}> {
  const flush = jest.fn(async () => ENTRY_ID);
  const { result } = renderHook(() =>
    useResonance({ routeEntryId: null, flush, userTimezone: TEST_TIMEZONE }),
  );
  await act(async () => {
    await result.current.requestResonance();
  });
  return { marginalia: result.current.marginalia, error: result.current.error };
}

beforeEach(() => {
  mockList.mockReset();
  mockGenerate.mockReset();
  mockDetect.mockReset();
  mockDetect.mockResolvedValue({ items: [], checked: true });
});

describe('a reflection the phone gave up on (#3915)', () => {
  it('reads the margin back and shows the notes the server saved late', async () => {
    mockGenerate.mockRejectedValue(timedOut());
    mockList.mockResolvedValue({ items: [note({ id: 9, journal_entry_id: ENTRY_ID })] });

    const { marginalia } = await runTimedOutPass();

    expect(mockList).toHaveBeenCalledWith(ENTRY_ID);
    expect(marginalia.map((n) => n.id)).toEqual([9]);
  });

  it('says the reflection will appear, and does not invite a second pass', async () => {
    mockGenerate.mockRejectedValue(timedOut());
    mockList.mockResolvedValue({ items: [] });

    const { error } = await runTimedOutPass();

    expect(error).toContain(LATE_REFLECTION_MESSAGE);
    expect(error).not.toMatch(/try (resonance )?again/i);
  });

  it('keeps the late message when the margin cannot be read back yet', async () => {
    mockGenerate.mockRejectedValue(timedOut());
    mockList.mockRejectedValue(new ApiError(503, 'unavailable'));

    const { marginalia, error } = await runTimedOutPass();

    expect(marginalia).toEqual([]);
    expect(error).toContain(LATE_REFLECTION_MESSAGE);
  });

  it('does not read the margin back after a failure the server answered', async () => {
    mockGenerate.mockRejectedValue(new ApiError(502, 'llm_provider_error'));

    const { error } = await runTimedOutPass();

    expect(mockList).not.toHaveBeenCalled();
    expect(error).not.toContain(LATE_REFLECTION_MESSAGE);
  });
});
