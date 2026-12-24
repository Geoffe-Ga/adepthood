/* eslint-env jest */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import { act, renderHook, waitFor } from '@testing-library/react-native';

import { TEST_TIMEZONE, note, resonancePayload, suggestion } from './resonanceTestKit';

import type {
  AcceptSuggestionResult,
  CompletionSuggestion,
  Marginalia,
  ResonanceResponse,
} from '@/api';
import { ApiError } from '@/api';
import { UNREACHABLE_MESSAGE, USER_FACING_ERROR_MESSAGES } from '@/api/errorMessages';
import { useHabitStore } from '@/store/useHabitStore';

const mockList = jest.fn() as jest.MockedFunction<
  (_id: number) => Promise<{ items: Marginalia[] }>
>;
const mockGenerate = jest.fn() as jest.MockedFunction<(_id: number) => Promise<ResonanceResponse>>;
const mockSugList = jest.fn() as jest.MockedFunction<
  (_id: number) => Promise<{ items: CompletionSuggestion[] }>
>;
const mockAccept = jest.fn() as jest.MockedFunction<
  (_id: number) => Promise<AcceptSuggestionResult>
>;
const mockDismiss = jest.fn() as jest.MockedFunction<
  (_id: number) => Promise<CompletionSuggestion>
>;
const mockLoadHabits = jest.fn() as jest.MockedFunction<(_tz?: string) => Promise<void>>;
const mockDetect = jest.fn() as jest.MockedFunction<
  (_id: number) => Promise<{ items: CompletionSuggestion[]; checked: boolean }>
>;

jest.mock('@/features/Habits/services/habitManager', () => ({
  habitManager: {
    loadHabits: (...a: unknown[]) =>
      (mockLoadHabits as unknown as (...x: unknown[]) => unknown)(...a),
  },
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
      list: (...a: unknown[]) => (mockSugList as unknown as (...x: unknown[]) => unknown)(...a),
      detect: (...a: unknown[]) => (mockDetect as unknown as (...x: unknown[]) => unknown)(...a),
      accept: (...a: unknown[]) => (mockAccept as unknown as (...x: unknown[]) => unknown)(...a),
      dismiss: (...a: unknown[]) => (mockDismiss as unknown as (...x: unknown[]) => unknown)(...a),
    },
  };
});

const {
  useResonance,
  EMPTY_BODY_MESSAGE,
  PAGE_NOT_SAVED,
  UNSAVED_PAGE_MESSAGE,
} = require('../useResonance');

beforeEach(() => {
  mockList.mockReset();
  mockGenerate.mockReset();
  mockSugList.mockReset();
  mockAccept.mockReset();
  mockDismiss.mockReset();
  mockDetect.mockReset();
  mockList.mockResolvedValue({ items: [] });
  mockSugList.mockResolvedValue({ items: [] });
  mockLoadHabits.mockReset();
  mockLoadHabits.mockResolvedValue(undefined);
  mockDetect.mockResolvedValue({ items: [], checked: true });
});

describe('useResonance', () => {
  it('loads existing marginalia on mount when the entry has an id', async () => {
    mockList.mockResolvedValue({ items: [note({ id: 1 }), note({ id: 2, anchor_start: 10 })] });
    const flush = jest.fn(async () => 7);
    const { result } = renderHook(() =>
      useResonance({ routeEntryId: 7, flush, userTimezone: TEST_TIMEZONE }),
    );
    await waitFor(() => expect(result.current.marginalia).toHaveLength(2));
    expect(mockList).toHaveBeenCalledWith(7);
  });

  it('flushes the save, then generates and stores notes', async () => {
    const flush = jest.fn(async () => 42);
    mockGenerate.mockResolvedValue(
      resonancePayload({ marginalia: [note({ id: 5, journal_entry_id: 42 })] }),
    );
    const { result } = renderHook(() =>
      useResonance({ routeEntryId: null, flush, userTimezone: TEST_TIMEZONE }),
    );

    await act(async () => {
      await result.current.requestResonance();
    });
    expect(flush).toHaveBeenCalledTimes(1);
    expect(mockGenerate).toHaveBeenCalledWith(42);
    expect(result.current.marginalia).toHaveLength(1);
  });

  it('returns wallet exhaustion to its recovery gate without a competing margin error', async () => {
    const flush = jest.fn(async () => 42);
    mockGenerate.mockRejectedValue(new ApiError(402, 'insufficient_offerings'));
    const { result } = renderHook(() =>
      useResonance({ routeEntryId: null, flush, userTimezone: TEST_TIMEZONE }),
    );

    let outcome: Awaited<ReturnType<typeof result.current.requestResonance>> | undefined;
    await act(async () => {
      outcome = await result.current.requestResonance();
    });
    expect(outcome).toBe('funding_required');
    expect(result.current.error).toBeNull();
    expect(result.current.loading).toBe(false);
  });

  it('still offers detected habits when literary resonance rejects the entry', async () => {
    const flush = jest.fn(async () => 42);
    mockGenerate.mockRejectedValue(new ApiError(502, 'llm_provider_error'));
    mockDetect.mockResolvedValue({
      checked: true,
      items: [suggestion({ id: 8, journal_entry_id: 42, anchor_text: 'I meditated' })],
    });
    const { result } = renderHook(() => useResonance({ routeEntryId: null, flush }));

    await act(async () => {
      await result.current.requestResonance();
    });

    expect(mockDetect).toHaveBeenCalledWith(42);
    expect(result.current.suggestions.map((item: CompletionSuggestion) => item.id)).toEqual([8]);
    expect(result.current.error).toContain("couldn't create a reflection");
    expect(result.current.error).toContain('still checked it for completed habits');
  });

  it('tells a vault-bound writer the pass was refused and uncharged, with detection unchecked', async () => {
    const flush = jest.fn(async () => 42);
    mockGenerate.mockRejectedValue(new ApiError(503, 'reflection_source_unavailable'));
    mockDetect.mockResolvedValue({ checked: false, items: [] });
    const { result } = renderHook(() => useResonance({ routeEntryId: null, flush }));

    let outcome: Awaited<ReturnType<typeof result.current.requestResonance>> | undefined;
    await act(async () => {
      outcome = await result.current.requestResonance();
    });

    expect(outcome).toBe('failed');
    expect(mockDetect).toHaveBeenCalledWith(42);
    expect(result.current.suggestions).toEqual([]);
    expect(result.current.error).toContain(
      "We couldn't create a reflection or check this entry for completed habits.",
    );
    expect(result.current.error).toContain(
      USER_FACING_ERROR_MESSAGES.reflection_source_unavailable,
    );
    expect(result.current.loading).toBe(false);
  });

  it('guards against concurrent generates (no double-charge on rapid taps)', async () => {
    const flush = jest.fn(async () => 42);
    let resolveGen: (_v: ResonanceResponse) => void = () => {};
    mockGenerate.mockReturnValue(
      new Promise<ResonanceResponse>((resolve) => {
        resolveGen = resolve;
      }),
    );
    const { result } = renderHook(() =>
      useResonance({ routeEntryId: null, flush, userTimezone: TEST_TIMEZONE }),
    );

    await act(async () => {
      void result.current.requestResonance();
      void result.current.requestResonance(); // second tap while first is in flight
      resolveGen(resonancePayload({ marginalia: [note({ id: 9 })] }));
    });
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(mockGenerate).toHaveBeenCalledTimes(1);
  });

  it('reports a gentle message when there is nothing to save', async () => {
    const flush = jest.fn(async () => null);
    const { result } = renderHook(() =>
      useResonance({ routeEntryId: null, flush, userTimezone: TEST_TIMEZONE }),
    );
    await act(async () => {
      await result.current.requestResonance();
    });
    expect(mockGenerate).not.toHaveBeenCalled();
    expect(result.current.error).toBeTruthy();
    expect(result.current.error).toBe(EMPTY_BODY_MESSAGE);
  });

  it('does not generate, or report an empty page, when the save did not land (#2980)', async () => {
    const flush = jest.fn(async () => PAGE_NOT_SAVED);
    const { result } = renderHook(() =>
      useResonance({ routeEntryId: 42, flush, userTimezone: TEST_TIMEZONE }),
    );

    let outcome: Awaited<ReturnType<typeof result.current.requestResonance>> | undefined;
    await act(async () => {
      outcome = await result.current.requestResonance();
    });

    expect(outcome).toBe('failed');
    expect(mockGenerate).not.toHaveBeenCalled();
    expect(mockDetect).not.toHaveBeenCalled();
    expect(result.current.error).not.toBe(EMPTY_BODY_MESSAGE);
    expect(result.current.error).toBe(UNSAVED_PAGE_MESSAGE);
    expect(result.current.loading).toBe(false);
  });

  it('runs the pass exactly once after an unsaved flush later lands (#2980)', async () => {
    const flush = jest.fn<() => Promise<number | typeof PAGE_NOT_SAVED>>();
    flush.mockResolvedValueOnce(PAGE_NOT_SAVED).mockResolvedValue(42);
    mockGenerate.mockResolvedValue(resonancePayload({ marginalia: [note({ id: 5 })] }));
    const { result } = renderHook(() =>
      useResonance({ routeEntryId: 42, flush, userTimezone: TEST_TIMEZONE }),
    );

    await act(async () => {
      await result.current.requestResonance();
    });
    expect(mockGenerate).not.toHaveBeenCalled();

    let outcome: Awaited<ReturnType<typeof result.current.requestResonance>> | undefined;
    await act(async () => {
      outcome = await result.current.requestResonance();
    });
    expect(outcome).toBe('completed');
    expect(mockGenerate).toHaveBeenCalledTimes(1);
    expect(mockGenerate).toHaveBeenCalledWith(42);
    expect(result.current.error).toBeNull();
  });

  it('a slow initial load resolving after a generate pass keeps the generated notes and suggestions', async () => {
    let resolveLoad: (_v: { items: Marginalia[] }) => void = () => {};
    let resolveSugLoad: (_v: { items: CompletionSuggestion[] }) => void = () => {};
    mockList.mockReturnValue(
      new Promise<{ items: Marginalia[] }>((resolve) => {
        resolveLoad = resolve;
      }),
    );
    mockSugList.mockReturnValue(
      new Promise<{ items: CompletionSuggestion[] }>((resolve) => {
        resolveSugLoad = resolve;
      }),
    );
    mockGenerate.mockResolvedValue(
      resonancePayload({
        marginalia: [note({ id: 9, anchor_start: 10 })],
        suggestions: [suggestion({ id: 9, anchor_start: 10 })],
      }),
    );
    const flush = jest.fn(async () => 7);
    const { result } = renderHook(() =>
      useResonance({ routeEntryId: 7, flush, userTimezone: TEST_TIMEZONE }),
    );

    await act(async () => {
      await result.current.requestResonance();
    });

    await act(async () => {
      resolveLoad({ items: [note({ id: 1 })] });
      resolveSugLoad({ items: [suggestion({ id: 1 })] });
    });

    expect(result.current.marginalia.map((m: Marginalia) => m.id)).toEqual([1, 9]);
    expect(result.current.suggestions.map((s: CompletionSuggestion) => s.id)).toEqual([1, 9]);
  });

  it('on a slow load resolving after a generate, the generated note wins an id collision', async () => {
    let resolveLoad: (_v: { items: Marginalia[] }) => void = () => {};
    mockList.mockReturnValue(
      new Promise<{ items: Marginalia[] }>((resolve) => {
        resolveLoad = resolve;
      }),
    );
    mockGenerate.mockResolvedValue(
      resonancePayload({ marginalia: [note({ id: 9, note: 'generated copy' })] }),
    );
    const flush = jest.fn(async () => 7);
    const { result } = renderHook(() =>
      useResonance({ routeEntryId: 7, flush, userTimezone: TEST_TIMEZONE }),
    );

    await act(async () => {
      await result.current.requestResonance();
    });

    await act(async () => {
      resolveLoad({ items: [note({ id: 9, note: 'stale server copy' })] });
    });

    expect(result.current.marginalia.map((m: Marginalia) => m.note)).toEqual(['generated copy']);
  });

  it('replaces the prior entry notes and suggestions when routeEntryId changes to a different entry', async () => {
    mockList.mockResolvedValueOnce({ items: [note({ id: 1 })] });
    mockSugList.mockResolvedValueOnce({ items: [suggestion({ id: 1 })] });
    const flush = jest.fn(async () => 7);
    const { result, rerender } = renderHook(
      ({ id }: { id: number }) =>
        useResonance({ routeEntryId: id, flush, userTimezone: TEST_TIMEZONE }),
      { initialProps: { id: 7 } },
    );
    await waitFor(() =>
      expect(result.current.marginalia.map((m: Marginalia) => m.id)).toEqual([1]),
    );

    mockList.mockResolvedValueOnce({
      items: [note({ id: 2, journal_entry_id: 8, anchor_start: 10 })],
    });
    mockSugList.mockResolvedValueOnce({
      items: [suggestion({ id: 2, journal_entry_id: 8, anchor_start: 10 })],
    });
    rerender({ id: 8 });

    await waitFor(() =>
      expect(result.current.marginalia.map((m: Marginalia) => m.id)).toEqual([2]),
    );
    expect(result.current.suggestions.map((s: CompletionSuggestion) => s.id)).toEqual([2]);
  });

  it('a stale privateMessage from a withheld pass is cleared when a later pass errors', async () => {
    const flush = jest.fn(async () => 42);
    mockGenerate.mockResolvedValueOnce(
      resonancePayload({ private_message: 'Intimate entry - resonance paused.' }),
    );
    const { result } = renderHook(() =>
      useResonance({ routeEntryId: null, flush, userTimezone: TEST_TIMEZONE }),
    );

    await act(async () => {
      await result.current.requestResonance();
    });
    expect(result.current.privateMessage).toBe('Intimate entry - resonance paused.');

    mockGenerate.mockRejectedValueOnce(new ApiError(500, 'boom'));
    await act(async () => {
      await result.current.requestResonance();
    });
    expect(result.current.privateMessage).toBeNull();
    expect(result.current.error).toBeTruthy();
  });
});

describe('useResonance — suggestions', () => {
  it('loads existing suggestions on mount when the entry has an id', async () => {
    mockSugList.mockResolvedValue({ items: [suggestion({ id: 1 }), suggestion({ id: 2 })] });
    const flush = jest.fn(async () => 7);
    const { result } = renderHook(() =>
      useResonance({ routeEntryId: 7, flush, userTimezone: TEST_TIMEZONE }),
    );
    await waitFor(() => expect(result.current.suggestions).toHaveLength(2));
    expect(mockSugList).toHaveBeenCalledWith(7);
  });

  it('merges suggestions from a generate pass, deduped + sorted by anchor', async () => {
    const flush = jest.fn(async () => 42);
    mockGenerate.mockResolvedValue(
      resonancePayload({
        suggestions: [
          suggestion({ id: 2, anchor_start: 20 }),
          suggestion({ id: 1, anchor_start: 0 }),
        ],
      }),
    );
    const { result } = renderHook(() =>
      useResonance({ routeEntryId: null, flush, userTimezone: TEST_TIMEZONE }),
    );
    await act(async () => {
      await result.current.requestResonance();
    });
    expect(result.current.suggestions.map((s: CompletionSuggestion) => s.id)).toEqual([1, 2]);
  });

  it('accept replaces the row with the accepted one and exposes the check-in', async () => {
    mockSugList.mockResolvedValue({ items: [suggestion({ id: 1, status: 'pending' })] });
    mockAccept.mockResolvedValue({
      suggestion: suggestion({ id: 1, status: 'accepted', accepted_at: '2026-06-02T00:00:00Z' }),
      check_in: {
        streak: 4,
        milestones: [{ threshold: 3 }],
        reason_code: 'streak_incremented',
        day_units: 1,
      },
    });
    const flush = jest.fn(async () => 7);
    const { result } = renderHook(() =>
      useResonance({ routeEntryId: 7, flush, userTimezone: TEST_TIMEZONE }),
    );
    await waitFor(() => expect(result.current.suggestions).toHaveLength(1));

    await act(async () => {
      await result.current.acceptSuggestion(1);
    });
    expect(mockAccept).toHaveBeenCalledWith(1);
    expect(result.current.suggestions[0]!.status).toBe('accepted');
    expect(result.current.acceptedCheckIns[1]?.streak).toBe(4);
    // The Habits tab and the shelf tile load on mount and stay mounted behind
    // this screen, so only this refresh makes them agree with the card.
    expect(mockLoadHabits).toHaveBeenCalledWith(TEST_TIMEZONE);
  });

  it('accepting a practice target re-reads the habits, since its linked habit may be marked off (#4161)', async () => {
    mockSugList.mockResolvedValue({
      items: [suggestion({ id: 1, target_type: 'practice', goal_id: null, user_practice_id: 5 })],
    });
    mockAccept.mockResolvedValue({
      suggestion: suggestion({
        id: 1,
        target_type: 'practice',
        goal_id: null,
        user_practice_id: 5,
        status: 'accepted',
      }),
      // A journal-attested session carries no check-in and no streak.
      check_in: null,
    });
    const flush = jest.fn(async () => 7);
    const { result } = renderHook(() =>
      useResonance({ routeEntryId: 7, flush, userTimezone: TEST_TIMEZONE }),
    );
    await waitFor(() => expect(result.current.suggestions).toHaveLength(1));

    await act(async () => {
      await result.current.acceptSuggestion(1);
    });
    expect(result.current.suggestions[0]!.status).toBe('accepted');
    expect(mockLoadHabits).toHaveBeenCalledWith(TEST_TIMEZONE);
  });

  it('accept leaves the row pending and surfaces a friendly error on failure', async () => {
    mockSugList.mockResolvedValue({ items: [suggestion({ id: 1, status: 'pending' })] });
    mockAccept.mockRejectedValue(new ApiError(409, 'already_dismissed'));
    const flush = jest.fn(async () => 7);
    const { result } = renderHook(() =>
      useResonance({ routeEntryId: 7, flush, userTimezone: TEST_TIMEZONE }),
    );
    await waitFor(() => expect(result.current.suggestions).toHaveLength(1));

    await act(async () => {
      await result.current.acceptSuggestion(1);
    });
    expect(result.current.suggestions[0]!.status).toBe('pending');
    // Names the task that failed and says the row survived it, then hands the
    // cause to formatApiError — which for a 409 is the conflict copy, not a
    // guess. The card is what the writer presses again, so it must stay named.
    expect(result.current.error).toContain("check-off didn't go through");
    expect(result.current.error).toContain('the card is still here');
    expect(result.current.error).toContain('conflicts with something we already have');
  });

  it('names the failed check-off without inventing a cause the browser cannot see', async () => {
    mockSugList.mockResolvedValue({ items: [suggestion({ id: 1, status: 'pending' })] });
    // What a blocked preflight and an unreachable host both look like.
    mockAccept.mockRejectedValue(new TypeError('Failed to fetch'));
    const flush = jest.fn(async () => 7);
    const { result } = renderHook(() =>
      useResonance({ routeEntryId: 7, flush, userTimezone: TEST_TIMEZONE }),
    );
    await waitFor(() => expect(result.current.suggestions).toHaveLength(1));

    await act(async () => {
      await result.current.acceptSuggestion(1);
    });
    expect(result.current.error).toContain("check-off didn't go through");
    expect(result.current.error).toContain(UNREACHABLE_MESSAGE);
    // The two are indistinguishable from here, so neither may be claimed.
    expect(result.current.error).not.toMatch(/offline|CORS|cross-origin|header/i);
  });

  it("retires the previous attempt's complaint once a later accept succeeds", async () => {
    mockSugList.mockResolvedValue({ items: [suggestion({ id: 1, status: 'pending' })] });
    mockAccept.mockRejectedValueOnce(new ApiError(409, 'already_dismissed'));
    mockAccept.mockResolvedValue({
      suggestion: suggestion({ id: 1, status: 'accepted' }),
      check_in: { streak: 1, milestones: [], reason_code: 'streak_started', day_units: 1 },
    });
    const flush = jest.fn(async () => 7);
    const { result } = renderHook(() =>
      useResonance({ routeEntryId: 7, flush, userTimezone: TEST_TIMEZONE }),
    );
    await waitFor(() => expect(result.current.suggestions).toHaveLength(1));

    await act(async () => {
      await result.current.acceptSuggestion(1);
    });
    expect(result.current.error).toBeTruthy();

    await act(async () => {
      await result.current.acceptSuggestion(1);
    });
    expect(result.current.error).toBeNull();
  });

  it("one card's success does not erase another card's live failure", async () => {
    mockSugList.mockResolvedValue({
      items: [suggestion({ id: 1, label: 'I ran' }), suggestion({ id: 2, label: 'I sat' })],
    });
    // Distinct copy per outcome, so a surviving error is provably card 1's and
    // not a generic truthy leftover: a 409 is the only source of this sentence.
    mockAccept.mockImplementation(async (id: number) => {
      if (id === 1) throw new ApiError(409, 'already_dismissed');
      return {
        suggestion: suggestion({ id: 2, label: 'I sat', status: 'accepted' }),
        check_in: { streak: 1, milestones: [], reason_code: 'streak_started', day_units: 1 },
      };
    });
    const flush = jest.fn(async () => 7);
    const { result } = renderHook(() =>
      useResonance({ routeEntryId: 7, flush, userTimezone: TEST_TIMEZONE }),
    );
    await waitFor(() => expect(result.current.suggestions).toHaveLength(2));

    await act(async () => {
      await result.current.acceptSuggestion(1);
    });
    expect(result.current.error).toContain('conflicts with something we already have');

    await act(async () => {
      await result.current.acceptSuggestion(2);
    });
    // Card 1 is still pending and still needs attention, so its complaint must
    // outlive a success that had nothing to do with it.
    const statusOf = (id: number): string =>
      (result.current.suggestions as CompletionSuggestion[]).find(
        (row: CompletionSuggestion) => row.id === id,
      )!.status;
    expect(statusOf(1)).toBe('pending');
    expect(statusOf(2)).toBe('accepted');
    expect(result.current.error).toContain('conflicts with something we already have');
  });

  it("a failed dismiss survives another card's successful accept", async () => {
    mockSugList.mockResolvedValue({
      items: [suggestion({ id: 1, label: 'I ran' }), suggestion({ id: 2, label: 'I sat' })],
    });
    mockDismiss.mockRejectedValue(new ApiError(409, 'already_dismissed'));
    mockAccept.mockResolvedValue({
      suggestion: suggestion({ id: 2, label: 'I sat', status: 'accepted' }),
      check_in: { streak: 1, milestones: [], reason_code: 'streak_started', day_units: 1 },
    });
    const flush = jest.fn(async () => 7);
    const { result } = renderHook(() =>
      useResonance({ routeEntryId: 7, flush, userTimezone: TEST_TIMEZONE }),
    );
    await waitFor(() => expect(result.current.suggestions).toHaveLength(2));

    await act(async () => {
      await result.current.dismissSuggestion(1);
    });
    expect(result.current.error).toContain('conflicts with something we already have');

    await act(async () => {
      await result.current.acceptSuggestion(2);
    });
    // Dismiss shares the margin's one error slot, so it is erasable the same
    // way -- and a reverted row is as much still-there as a pending one.
    expect(result.current.error).toContain('conflicts with something we already have');
  });

  it('a card that dismisses cleanly on retry retires its own complaint', async () => {
    mockSugList.mockResolvedValue({ items: [suggestion({ id: 1, label: 'I ran' })] });
    mockDismiss.mockRejectedValueOnce(new ApiError(409, 'already_dismissed'));
    mockDismiss.mockResolvedValue(suggestion({ id: 1, status: 'dismissed' }));
    const flush = jest.fn(async () => 7);
    const { result } = renderHook(() =>
      useResonance({ routeEntryId: 7, flush, userTimezone: TEST_TIMEZONE }),
    );
    await waitFor(() => expect(result.current.suggestions).toHaveLength(1));

    await act(async () => {
      await result.current.dismissSuggestion(1);
    });
    expect(result.current.error).toBeTruthy();

    await act(async () => {
      await result.current.dismissSuggestion(1);
    });
    // The row is gone now, so a complaint about it would point at nothing.
    expect(result.current.error).toBeNull();
  });

  it('dismiss optimistically removes the row', async () => {
    mockSugList.mockResolvedValue({ items: [suggestion({ id: 1 }), suggestion({ id: 2 })] });
    mockDismiss.mockResolvedValue(suggestion({ id: 1, status: 'dismissed' }));
    const flush = jest.fn(async () => 7);
    const { result } = renderHook(() =>
      useResonance({ routeEntryId: 7, flush, userTimezone: TEST_TIMEZONE }),
    );
    await waitFor(() => expect(result.current.suggestions).toHaveLength(2));

    await act(async () => {
      await result.current.dismissSuggestion(1);
    });
    expect(result.current.suggestions.map((s: CompletionSuggestion) => s.id)).toEqual([2]);
  });

  it('dismiss reverts the optimistic removal on error', async () => {
    mockSugList.mockResolvedValue({ items: [suggestion({ id: 1 }), suggestion({ id: 2 })] });
    mockDismiss.mockRejectedValue(new ApiError(500, 'boom'));
    const flush = jest.fn(async () => 7);
    const { result } = renderHook(() =>
      useResonance({ routeEntryId: 7, flush, userTimezone: TEST_TIMEZONE }),
    );
    await waitFor(() => expect(result.current.suggestions).toHaveLength(2));

    await act(async () => {
      await result.current.dismissSuggestion(1);
    });
    expect(result.current.suggestions.map((s: CompletionSuggestion) => s.id)).toEqual([1, 2]); // reverted
    expect(result.current.error).toBeTruthy();
  });

  it('a suggestion generated mid-dismiss survives a failed dismiss', async () => {
    mockSugList.mockResolvedValue({ items: [suggestion({ id: 1 })] });
    const flush = jest.fn(async () => 7);
    const { result } = renderHook(() =>
      useResonance({ routeEntryId: 7, flush, userTimezone: TEST_TIMEZONE }),
    );
    await waitFor(() => expect(result.current.suggestions).toHaveLength(1));

    let rejectDismiss: (_e: unknown) => void = () => {};
    mockDismiss.mockReturnValue(
      new Promise<CompletionSuggestion>((_resolve, reject) => {
        rejectDismiss = reject;
      }),
    );
    let dismissPromise: Promise<void> = Promise.resolve();
    act(() => {
      dismissPromise = result.current.dismissSuggestion(1);
    });
    expect(result.current.suggestions).toHaveLength(0);

    mockGenerate.mockResolvedValue(
      resonancePayload({ suggestions: [suggestion({ id: 2, anchor_start: 20 })] }),
    );
    await act(async () => {
      await result.current.requestResonance();
    });
    expect(result.current.suggestions.map((s: CompletionSuggestion) => s.id)).toContain(2);

    await act(async () => {
      rejectDismiss(new ApiError(500, 'boom'));
      await dismissPromise;
    });
    expect(result.current.suggestions.map((s: CompletionSuggestion) => s.id)).toEqual([1, 2]);
    expect(result.current.error).toBeTruthy();
  });
});

describe('warming the habit store for an offer', () => {
  it('warms once per mount, and not again when the writer edits their timezone', async () => {
    // The zone is a dependency of the warm-up effect, so a profile edit re-runs
    // it -- and `loadHabits` is stubbed here, so the store is STILL empty when
    // it does. The empty-store gate therefore cannot stop a second round trip;
    // only the once-per-mount ref can. Nothing else in the suite re-runs that
    // effect, which is why `toHaveBeenCalledTimes(1)` on a single render passes
    // with the ref deleted.
    useHabitStore.getState().setHabits([]);
    mockSugList.mockResolvedValue({ items: [suggestion({ target_type: 'habit' })] });
    const flush = jest.fn(async () => 7);

    const { rerender } = renderHook(
      ({ tz }: { tz: string }) => useResonance({ routeEntryId: 7, flush, userTimezone: tz }),
      { initialProps: { tz: 'America/Chicago' } },
    );

    await waitFor(() => expect(mockLoadHabits).toHaveBeenCalledTimes(1));
    expect(mockLoadHabits).toHaveBeenCalledWith('America/Chicago');

    // `rerender` flushes effects, so the count below is final, not merely
    // not-yet-incremented.
    await act(async () => {
      rerender({ tz: 'Pacific/Auckland' });
    });

    expect(mockLoadHabits).toHaveBeenCalledTimes(1);
  });

  it('does not warm the store for a practice-only offer', async () => {
    useHabitStore.getState().setHabits([]);
    mockSugList.mockResolvedValue({
      items: [suggestion({ target_type: 'practice', goal_id: null, user_practice_id: 4 })],
    });
    const flush = jest.fn(async () => 7);

    const { result } = renderHook(() =>
      useResonance({ routeEntryId: 7, flush, userTimezone: TEST_TIMEZONE }),
    );

    await waitFor(() => expect(result.current.suggestions).toHaveLength(1));
    expect(mockLoadHabits).not.toHaveBeenCalled();
  });
});
