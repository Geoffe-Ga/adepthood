/* eslint-env jest */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import { act, fireEvent, render, waitFor, within } from '@testing-library/react-native';
import React from 'react';
import { StyleSheet } from 'react-native';

/**
 * Covers the JournalEntryScreen care-surface placement:
 * - When a resonance pass yields ``care``, ``CareSupportNote`` (testID
 *   ``"care-support"``) mounts at the SCREEN level — a direct sibling of
 *   ``JournalPage`` inside ``journal-screen``, NOT anywhere inside
 *   ``journal-margin-column`` or ``journal-sheet``.
 * - On an ordinary pass (no care), ``care-support`` is absent entirely.
 */
import type { CareResponse, JournalMessage, ResonanceResponse } from '@/api';
import { contentColumn } from '@/design/tokens';
import { DEFAULT_IDLE_DELAY_MS } from '@/hooks/useIdle';

// ---------------------------------------------------------------------------
// API mocks — mirrors the shape in JournalEntryScreen.test.tsx exactly.
// ---------------------------------------------------------------------------

const mockGet = jest.fn() as jest.MockedFunction<(_id: number) => Promise<JournalMessage>>;
const mockCreate = jest.fn() as jest.MockedFunction<(_e: unknown) => Promise<JournalMessage>>;
const mockUpdate = jest.fn() as jest.MockedFunction<
  (_id: number, _p: unknown) => Promise<JournalMessage>
>;

const mockList = jest.fn() as jest.MockedFunction<(_id: number) => Promise<{ items: unknown[] }>>;
const mockGenerate = jest.fn() as jest.MockedFunction<(_id: number) => Promise<ResonanceResponse>>;
const mockRespond = jest.fn() as jest.MockedFunction<(_w: number, _b: string) => Promise<unknown>>;

// ``useAuth`` throws outside a provider; the screen reads only the zone.
// These specs are about what a pass produces, not about the note in front of it:
// render as a reader who has already read the cost note and set it aside.
jest.mock('@/storage/resonanceExplainerStorage', () => require('./resonanceExplainerTestKit'));

jest.mock('@/context/AuthContext', () => require('./authContextTestKit'));

jest.mock('@/api', () => ({
  ...require('./journalUiFlagsTestKit'),
  ...require('./readingRouteTestKit'),
  journal: {
    get: (...a: unknown[]) => (mockGet as unknown as (...x: unknown[]) => unknown)(...a),
    create: (...a: unknown[]) => (mockCreate as unknown as (...x: unknown[]) => unknown)(...a),
    update: (...a: unknown[]) => (mockUpdate as unknown as (...x: unknown[]) => unknown)(...a),
  },
  prompts: {
    respond: (...a: unknown[]) => (mockRespond as unknown as (...x: unknown[]) => unknown)(...a),
  },
  resonance: {
    list: (...a: unknown[]) => (mockList as unknown as (...x: unknown[]) => unknown)(...a),
    generate: (...a: unknown[]) => (mockGenerate as unknown as (...x: unknown[]) => unknown)(...a),
  },
  completionSuggestions: {
    list: jest.fn(() => Promise.resolve({ items: [] })),
    accept: jest.fn(),
    dismiss: jest.fn(),
  },
  promotions: {
    list: jest.fn(() => Promise.resolve([])),
    create: jest.fn(),
    remove: jest.fn(),
    setIncluded: jest.fn(),
  },
}));

jest.mock('@/navigation/hooks', () => ({
  ...(jest.requireActual('@/navigation/hooks') as Record<string, unknown>),
  useAppNavigation: () => ({ navigate: jest.fn(), setOptions: jest.fn() }),
}));

jest.mock('@/context/ApiKeyContext', () => require('./apiKeyContextTestKit'));

const JournalEntryScreen = require('../JournalEntryScreen').default;

// ---------------------------------------------------------------------------
// Factories
// ---------------------------------------------------------------------------

function entry(overrides: Partial<JournalMessage> = {}): JournalMessage {
  return {
    id: 7,
    message: 'Today felt very dark.',
    sender: 'user',
    timestamp: '2026-06-01T00:00:00Z',
    tag: 'freeform' as JournalMessage['tag'],
    practice_session_id: null,
    user_practice_id: null,
    title: 'A heavy day',
    status: 'draft',
    updated_at: '2026-06-01T00:00:00Z',
    ...overrides,
  };
}

function carePayload(): CareResponse {
  return {
    title: "You're not alone in this",
    message: 'What you shared sounds heavy. Here are some people who can help right now.',
    resources: [
      {
        kind: 'hotline',
        name: '988 Suicide & Crisis Lifeline',
        contact: '988',
        what_it_is: 'Free, confidential crisis support — call or text anytime.',
      },
    ],
  };
}

function resonancePayload(care: CareResponse | null = null): ResonanceResponse {
  return {
    marginalia: [],
    suggestions: [],
    remaining_messages: 48,
    remaining_balance: 0,
    monthly_reset_date: '2026-07-01T00:00:00Z',
    care,
  };
}

function renderScreen(
  params?: {
    entryId?: number;
    weekNumber?: number;
    promptQuestion?: string;
    prefillTitle?: string;
    practiceSessionId?: number;
  },
  extraProps: Record<string, unknown> = {},
) {
  const route = { key: 'k', name: 'JournalEntry' as const, params };
  const navigation = { navigate: jest.fn(), goBack: jest.fn(), push: jest.fn() };
  const Screen = JournalEntryScreen as unknown as React.ComponentType<Record<string, unknown>>;
  return {
    ...render(<Screen navigation={navigation} route={route} {...extraProps} />),
    navigation,
  };
}

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

beforeEach(() => {
  mockGet.mockReset();
  mockCreate.mockReset();
  mockUpdate.mockReset();
  mockCreate.mockResolvedValue(entry({ id: 42 }));
  mockUpdate.mockResolvedValue(entry({ id: 42 }));
  mockList.mockReset();
  mockList.mockResolvedValue({ items: [] });
  mockGenerate.mockReset();
  mockRespond.mockReset();
  mockRespond.mockResolvedValue({});
});

// ---------------------------------------------------------------------------
// Placement tests
// ---------------------------------------------------------------------------

describe('JournalEntryScreen — care-support surface placement (issue #891)', () => {
  it('does NOT render care-support on an ordinary resonance pass (no care)', async () => {
    jest.useFakeTimers();
    try {
      mockCreate.mockResolvedValue(entry({ id: 42 }));
      mockGenerate.mockResolvedValue(resonancePayload(null));

      const { getByTestId, queryByTestId } = renderScreen(undefined, { autosaveDelayMs: 100 });

      fireEvent.changeText(getByTestId('journal-body-input'), 'A peaceful thought.');
      // Advance autosave debounce: create fires, entry gets id=42.
      await act(async () => {
        await jest.advanceTimersByTimeAsync(100);
      });
      // Advance idle timer: isIdle flips true, visible=true, button is findable.
      await act(async () => {
        await jest.advanceTimersByTimeAsync(DEFAULT_IDLE_DELAY_MS);
      });

      // Trigger the resonance generate pass.
      await act(async () => {
        fireEvent.press(getByTestId('get-resonance-button'));
        await Promise.resolve();
      });

      expect(queryByTestId('care-support')).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  it('holds the care surfaces to the shared reading margin on a laptop', async () => {
    const { getByTestId } = renderScreen();
    const surfaces = getByTestId('journal-care-surfaces');
    expect(StyleSheet.flatten(surfaces.props.contentContainerStyle)).toMatchObject(contentColumn);
    await act(async () => {});
  });

  it('mounts care-support when the resonance pass returns care', async () => {
    jest.useFakeTimers();
    try {
      mockCreate.mockResolvedValue(entry({ id: 42 }));
      mockGenerate.mockResolvedValue(resonancePayload(carePayload()));

      const { getByTestId } = renderScreen(undefined, { autosaveDelayMs: 100 });

      fireEvent.changeText(getByTestId('journal-body-input'), 'Today felt very dark.');
      // Advance autosave debounce: create fires, entry gets id=42.
      await act(async () => {
        await jest.advanceTimersByTimeAsync(100);
      });
      // Advance idle timer: isIdle flips true, visible=true, button is findable.
      await act(async () => {
        await jest.advanceTimersByTimeAsync(DEFAULT_IDLE_DELAY_MS);
      });

      await act(async () => {
        fireEvent.press(getByTestId('get-resonance-button'));
        await Promise.resolve();
      });

      await waitFor(() => expect(getByTestId('care-support')).toBeTruthy());
    } finally {
      jest.useRealTimers();
    }
  });

  it('care-support is a child of journal-screen, NOT of journal-margin-column', async () => {
    jest.useFakeTimers();
    try {
      mockCreate.mockResolvedValue(entry({ id: 42 }));
      mockGenerate.mockResolvedValue(resonancePayload(carePayload()));

      const { getByTestId } = renderScreen(undefined, { autosaveDelayMs: 100 });

      fireEvent.changeText(getByTestId('journal-body-input'), 'Today felt very dark.');
      // Advance autosave debounce: create fires, entry gets id=42.
      await act(async () => {
        await jest.advanceTimersByTimeAsync(100);
      });
      // Advance idle timer: isIdle flips true, visible=true, button is findable.
      await act(async () => {
        await jest.advanceTimersByTimeAsync(DEFAULT_IDLE_DELAY_MS);
      });

      await act(async () => {
        fireEvent.press(getByTestId('get-resonance-button'));
        await Promise.resolve();
      });

      await waitFor(() => expect(getByTestId('care-support')).toBeTruthy());

      // The margin column must NOT contain care-support.
      expect(within(getByTestId('journal-margin-column')).queryByTestId('care-support')).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  it('care-support is NOT a descendant of journal-sheet or journal-page', async () => {
    jest.useFakeTimers();
    try {
      mockCreate.mockResolvedValue(entry({ id: 42 }));
      mockGenerate.mockResolvedValue(resonancePayload(carePayload()));

      const { getByTestId } = renderScreen(undefined, { autosaveDelayMs: 100 });

      fireEvent.changeText(getByTestId('journal-body-input'), 'Today felt very dark.');
      // Advance autosave debounce: create fires, entry gets id=42.
      await act(async () => {
        await jest.advanceTimersByTimeAsync(100);
      });
      // Advance idle timer: isIdle flips true, visible=true, button is findable.
      await act(async () => {
        await jest.advanceTimersByTimeAsync(DEFAULT_IDLE_DELAY_MS);
      });

      await act(async () => {
        fireEvent.press(getByTestId('get-resonance-button'));
        await Promise.resolve();
      });

      await waitFor(() => expect(getByTestId('care-support')).toBeTruthy());

      // Confirm care-support is NOT inside journal-sheet or journal-page.
      expect(within(getByTestId('journal-sheet')).queryByTestId('care-support')).toBeNull();
      expect(within(getByTestId('journal-page')).queryByTestId('care-support')).toBeNull();

      // The screen cannot scroll, so a card taller than its share must scroll
      // inside it, or its last resources are cut off at large text (#3480).
      const surfaces = getByTestId('journal-care-surfaces');
      expect(within(surfaces).getByTestId('care-support')).toBeTruthy();
      expect(surfaces.props.scrollEnabled).not.toBe(false);
      expect(StyleSheet.flatten(surfaces.props.style)).toMatchObject({
        maxHeight: '60%',
        flexGrow: 0,
      });
    } finally {
      jest.useRealTimers();
    }
  });
  it('the X leaves only the reopen line on screen, still outside the page (#2862)', async () => {
    jest.useFakeTimers();
    try {
      mockCreate.mockResolvedValue(entry({ id: 42 }));
      mockGenerate.mockResolvedValue(resonancePayload(carePayload()));

      const { getByTestId } = renderScreen(undefined, { autosaveDelayMs: 100 });

      fireEvent.changeText(getByTestId('journal-body-input'), 'Today felt very dark.');
      await act(async () => {
        await jest.advanceTimersByTimeAsync(100);
      });
      await act(async () => {
        await jest.advanceTimersByTimeAsync(DEFAULT_IDLE_DELAY_MS);
      });
      await act(async () => {
        fireEvent.press(getByTestId('get-resonance-button'));
        await Promise.resolve();
      });
      await waitFor(() => expect(getByTestId('care-support-card')).toBeTruthy());

      fireEvent.press(getByTestId('care-dismiss'));

      // Jest has no layout, so the page's rise is asserted structurally here and
      // measured in the browser lane (journal-care-support.browser.e2e).
      const surface = within(getByTestId('care-support'));
      expect(surface.queryByTestId('care-support-card')).toBeNull();
      expect(surface.queryAllByTestId(/^care-resource-/)).toHaveLength(0);
      expect(surface.queryByRole('header')).toBeNull();
      expect(surface.getByTestId('care-reopen')).toBeTruthy();
      expect(within(getByTestId('journal-page')).queryByTestId('care-reopen')).toBeNull();
      expect(within(getByTestId('journal-margin-column')).queryByTestId('care-reopen')).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });
});
