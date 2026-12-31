/* eslint-env jest */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import React from 'react';

// Finishing a page checks it for tracked habits and practices it says were done
// (#4160). These pin when the page asks, that what comes back is only an offer,
// and that a check that could not run leaves a finished page alone.
import type { CompletionSuggestion, JournalMessage } from '@/api';
import { settle } from '@/testing/asyncSettle';

const mockGet = jest.fn() as jest.MockedFunction<(_id: number) => Promise<JournalMessage>>;
const mockCreate = jest.fn() as jest.MockedFunction<(_e: unknown) => Promise<JournalMessage>>;
const mockUpdate = jest.fn() as jest.MockedFunction<
  (_id: number, _p: unknown) => Promise<JournalMessage>
>;
const mockList = jest.fn() as jest.MockedFunction<(_id: number) => Promise<{ items: unknown[] }>>;
const mockCompletionList = jest.fn() as jest.MockedFunction<
  (_id: number) => Promise<{ items: CompletionSuggestion[] }>
>;
const mockAccept = jest.fn();
const mockDetect = jest.fn() as jest.MockedFunction<
  (_id: number) => Promise<{ items: CompletionSuggestion[]; checked: boolean }>
>;

jest.mock('@/api', () => ({
  ...require('./journalUiFlagsTestKit'),
  ...require('./readingRouteTestKit'),
  journal: {
    get: (...a: unknown[]) => (mockGet as unknown as (...x: unknown[]) => unknown)(...a),
    create: (...a: unknown[]) => (mockCreate as unknown as (...x: unknown[]) => unknown)(...a),
    update: (...a: unknown[]) => (mockUpdate as unknown as (...x: unknown[]) => unknown)(...a),
  },
  prompts: {
    respond: jest.fn(),
  },
  resonance: {
    list: (...a: unknown[]) => (mockList as unknown as (...x: unknown[]) => unknown)(...a),
    generate: jest.fn(),
  },
  completionSuggestions: {
    list: (...a: unknown[]) =>
      (mockCompletionList as unknown as (...x: unknown[]) => unknown)(...a),
    detect: (...a: unknown[]) => (mockDetect as unknown as (...x: unknown[]) => unknown)(...a),
    accept: (...a: unknown[]) => (mockAccept as unknown as (...x: unknown[]) => unknown)(...a),
    dismiss: jest.fn(),
  },
  promotions: {
    create: jest.fn(),
    remove: jest.fn(),
    setIncluded: jest.fn(),
    list: jest.fn(() => Promise.resolve([])),
  },
}));

jest.mock('@/navigation/hooks', () => ({
  ...(jest.requireActual('@/navigation/hooks') as Record<string, unknown>),
  useAppNavigation: () => ({ navigate: jest.fn(), setOptions: jest.fn() }),
}));
jest.mock('@/storage/resonanceExplainerStorage', () => require('./resonanceExplainerTestKit'));
jest.mock('@/context/AuthContext', () => ({
  useAuth: () => require('./authContextTestKit').useAuth(),
}));
jest.mock('@/features/Habits/services/habitManager', () => ({
  habitManager: { loadHabits: jest.fn(() => Promise.resolve()) },
}));
jest.mock('@/context/ApiKeyContext', () => require('./apiKeyContextTestKit'));

const JournalEntryScreen = require('../JournalEntryScreen').default;

const ENTRY_ID = 7;

function entry(overrides: Partial<JournalMessage> = {}): JournalMessage {
  return {
    id: ENTRY_ID,
    message: 'I went on my daily run.',
    sender: 'user',
    timestamp: '2026-06-01T00:00:00Z',
    tag: 'freeform' as JournalMessage['tag'],
    practice_session_id: null,
    user_practice_id: null,
    title: 'Runs',
    status: 'draft',
    updated_at: '2026-06-01T00:00:00Z',
    ...overrides,
  };
}

const OFFER: CompletionSuggestion = {
  id: 90,
  journal_entry_id: ENTRY_ID,
  target_type: 'habit',
  goal_id: 3,
  user_practice_id: null,
  label: 'Daily run',
  anchor_start: 13,
  anchor_end: 22,
  anchor_text: 'daily run',
  completed_units: null,
  completed_on: null,
  logged_on: null,
  status: 'pending',
  accepted_at: null,
  created_at: '',
  updated_at: '',
};

async function openPage(stored: JournalMessage, params: { justSaved?: boolean } = {}) {
  mockGet.mockResolvedValue(stored);
  const route = {
    key: 'k',
    name: 'JournalEntry' as const,
    params: { entryId: stored.id, ...params },
  };
  const navigation = { navigate: jest.fn(), goBack: jest.fn(), push: jest.fn() };
  const Screen = JournalEntryScreen as unknown as React.ComponentType<Record<string, unknown>>;
  const view = render(<Screen navigation={navigation} route={route} />);
  await settle();
  return view;
}

type Page = Awaited<ReturnType<typeof openPage>>;

async function pressFinish(view: Page): Promise<void> {
  await act(async () => {
    fireEvent.press(view.getByTestId('journal-finish-button'));
  });
  await settle();
}

beforeEach(() => {
  jest.clearAllMocks();
  mockUpdate.mockImplementation((id, patch) =>
    Promise.resolve(entry({ id, ...(patch as Partial<JournalMessage>) })),
  );
  mockList.mockResolvedValue({ items: [] });
  mockCompletionList.mockResolvedValue({ items: [] });
  mockDetect.mockResolvedValue({ items: [], checked: true });
});

describe('finishing a page checks it for completed habits', () => {
  it('offers what the page says was done, and logs nothing by itself', async () => {
    mockDetect.mockResolvedValue({ items: [OFFER], checked: true });
    const view = await openPage(entry());
    expect(mockDetect).not.toHaveBeenCalled();

    await pressFinish(view);

    expect(mockDetect).toHaveBeenCalledTimes(1);
    expect(mockDetect).toHaveBeenCalledWith(ENTRY_ID);
    expect(await view.findByTestId('suggestion-90-accept')).toBeTruthy();
    expect(mockAccept).not.toHaveBeenCalled();
  });

  it('asks only once the finished words are saved', async () => {
    const order: string[] = [];
    mockUpdate.mockImplementation(async (id) => {
      order.push('saved');
      return entry({ id, status: 'finished' });
    });
    mockDetect.mockImplementation(async () => {
      order.push('checked');
      return { items: [], checked: true };
    });

    await pressFinish(await openPage(entry()));

    expect(order).toEqual(['saved', 'checked']);
  });

  it('does not ask when the finish itself failed', async () => {
    mockUpdate.mockRejectedValue(new Error('offline'));

    const view = await openPage(entry());
    await pressFinish(view);

    expect(view.getByTestId('journal-finish-button')).toBeTruthy();
    expect(mockDetect).not.toHaveBeenCalled();
  });

  it('never asks about an Intimate page', async () => {
    await pressFinish(await openPage(entry({ classification: 'intimate' })));

    expect(mockUpdate).toHaveBeenCalled();
    expect(mockDetect).not.toHaveBeenCalled();
  });

  it.each([
    ['no key to pay with', Object.assign(new Error('payment required'), { status: 402 })],
    ['a provider that is away', Object.assign(new Error('unavailable'), { status: 503 })],
    ['no connection', new TypeError('Network request failed')],
  ])('stays quiet on %s: the page is finished and shows no error', async (_why, failure) => {
    mockDetect.mockRejectedValue(failure);

    const view = await openPage(entry());
    await pressFinish(view);

    expect(mockDetect).toHaveBeenCalledTimes(1);
    expect(view.queryByTestId('journal-finish-button')).toBeNull();
    expect(view.queryByTestId('journal-resonance-error')).toBeNull();
  });
});

describe('a photographed page arrives already finished', () => {
  it('is checked once when it opens', async () => {
    mockDetect.mockResolvedValue({ items: [OFFER], checked: true });

    const view = await openPage(entry({ status: 'finished' }), { justSaved: true });

    await waitFor(() => expect(view.getByTestId('suggestion-90')).toBeTruthy());
    expect(mockDetect).toHaveBeenCalledTimes(1);
  });

  it('is not checked when it was kept Intimate', async () => {
    await openPage(entry({ status: 'finished', classification: 'intimate' }), { justSaved: true });

    expect(mockGet).toHaveBeenCalled();
    expect(mockDetect).not.toHaveBeenCalled();
  });

  it('leaves an older finished page alone when it is only reopened', async () => {
    await openPage(entry({ status: 'finished' }));

    expect(mockGet).toHaveBeenCalled();
    expect(mockDetect).not.toHaveBeenCalled();
  });
});
