/* eslint-env jest */
// #3661: on the web a reader highlights words of a finished page and the
// Promote pill comes to them, with "Promote a quote" still there as the
// keyboard's way in. Both ways end in the one promote.
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { act, fireEvent, render, within } from '@testing-library/react-native';
import React from 'react';

import { FLOATING_PROMOTE_TEST_ID } from '../FloatingPromoteButton';
import { PROMOTED_NOTICE_COPY } from '../promoteExplainerCopy';

import { selectRendered } from './renderedSelectionTestKit';

import type { JournalMessage, PromotedQuote } from '@/api';

const Platform = require('react-native').Platform as { OS: string };

let mockDismissed = true;
const mockGet = jest.fn() as jest.MockedFunction<(_id: number) => Promise<JournalMessage>>;
const mockCreate = jest.fn() as jest.MockedFunction<(_e: unknown) => Promise<JournalMessage>>;
const mockUpdate = jest.fn() as jest.MockedFunction<
  (_id: number, _p: unknown) => Promise<JournalMessage>
>;
const mockList = jest.fn() as jest.MockedFunction<(_id: number) => Promise<{ items: unknown[] }>>;
const mockCompletionList = jest.fn() as jest.MockedFunction<
  (_id: number) => Promise<{ items: unknown[] }>
>;
const mockPromote = jest.fn() as jest.MockedFunction<
  (_entryId: number, _span: { anchor_start: number; anchor_end: number }) => Promise<PromotedQuote>
>;
const mockRemovePromotion = jest.fn() as jest.MockedFunction<(_id: number) => Promise<void>>;
const mockPromotionsList = jest.fn() as jest.MockedFunction<
  (_entryId: number) => Promise<PromotedQuote[]>
>;

// ``useAuth`` throws outside a provider; the screen reads only the zone.
jest.mock('@/context/AuthContext', () => require('./authContextTestKit'));

jest.mock('@/api', () => ({
  ...require('./journalUiFlagsTestKit'),
  journal: {
    get: (...a: unknown[]) => (mockGet as unknown as (...x: unknown[]) => unknown)(...a),
    create: (...a: unknown[]) => (mockCreate as unknown as (...x: unknown[]) => unknown)(...a),
    update: (...a: unknown[]) => (mockUpdate as unknown as (...x: unknown[]) => unknown)(...a),
  },
  prompts: { respond: jest.fn() },
  resonance: {
    list: (...a: unknown[]) => (mockList as unknown as (...x: unknown[]) => unknown)(...a),
    generate: jest.fn(),
  },
  completionSuggestions: {
    list: (...a: unknown[]) =>
      (mockCompletionList as unknown as (...x: unknown[]) => unknown)(...a),
    accept: jest.fn(),
    dismiss: jest.fn(),
  },
  promotions: {
    create: (...a: unknown[]) => (mockPromote as unknown as (...x: unknown[]) => unknown)(...a),
    remove: (...a: unknown[]) =>
      (mockRemovePromotion as unknown as (...x: unknown[]) => unknown)(...a),
    setIncluded: jest.fn(),
    list: (...a: unknown[]) =>
      (mockPromotionsList as unknown as (...x: unknown[]) => unknown)(...a),
  },
}));

jest.mock('@/navigation/hooks', () => ({
  ...(jest.requireActual('@/navigation/hooks') as Record<string, unknown>),
  useAppNavigation: () => ({ navigate: jest.fn(), setOptions: jest.fn() }),
}));

jest.mock('@/context/ApiKeyContext', () => require('./apiKeyContextTestKit'));
jest.mock('@/storage/promoteExplainerStorage', () => ({
  loadPromoteExplainerDismissed: () => Promise.resolve(mockDismissed),
  savePromoteExplainerDismissed: () => Promise.resolve(),
}));
// The pill leaves at once, so no fade outlives a test.
jest.mock('@/hooks/useReducedMotion', () => ({
  useReducedMotion: () => true,
  useReducedMotionSetting: () => true,
}));
jest.mock('../useRenderedSelection', () => require('./renderedSelectionTestKit'));

const JournalEntryScreen = require('../JournalEntryScreen').default;

const BODY = 'A page about a daily run to the river and back.';
const RUN = { start: 15, end: 24 };
const RUN_ANCHOR = { anchor_start: 15, anchor_end: 24 };

function finishedPage(): JournalMessage {
  return {
    id: 7,
    message: BODY,
    sender: 'user',
    timestamp: '2026-06-01T00:00:00Z',
    tag: 'freeform' as JournalMessage['tag'],
    practice_session_id: null,
    user_practice_id: null,
    title: 'Runs',
    status: 'finished',
    updated_at: '2026-06-01T00:00:00Z',
  };
}

function runQuote(): PromotedQuote {
  return {
    id: 90,
    source_kind: 'entry',
    source_entry_id: 7,
    source_content_id: null,
    source_marginalia_id: null,
    ...RUN_ANCHOR,
    anchor_text: BODY.slice(RUN.start, RUN.end),
    pending: true,
    stale: false,
  };
}

type RenderResult = ReturnType<typeof render>;

async function openPage(): Promise<RenderResult> {
  const route = { key: 'k', name: 'JournalEntry' as const, params: { entryId: 7 } };
  const navigation = { navigate: jest.fn(), goBack: jest.fn(), push: jest.fn() };
  const Screen = JournalEntryScreen as unknown as React.ComponentType<Record<string, unknown>>;
  const utils = render(<Screen navigation={navigation} route={route} />);
  await utils.findByTestId('journal-body-read');
  return utils;
}

async function press(utils: RenderResult, testID: string): Promise<void> {
  await act(async () => {
    fireEvent.press(utils.getByTestId(testID));
  });
}

let originalOS: string;
beforeEach(() => {
  originalOS = Platform.OS;
  Platform.OS = 'web';
  mockDismissed = true;
  mockGet.mockResolvedValue(finishedPage());
  mockList.mockResolvedValue({ items: [] });
  mockCompletionList.mockResolvedValue({ items: [] });
  mockPromotionsList.mockResolvedValue([]);
  mockPromote.mockReset();
  mockPromote.mockResolvedValue(runQuote());
});
afterEach(() => {
  Platform.OS = originalOS;
});

describe('JournalEntryScreen -- highlighting on the web', () => {
  it('raises the pill over highlighted words and promotes them where they were read', async () => {
    const utils = await openPage();
    expect(utils.queryByTestId(FLOATING_PROMOTE_TEST_ID)).toBeNull();
    selectRendered(RUN);

    within(utils.getByTestId(FLOATING_PROMOTE_TEST_ID)).getByText('Promote selection');
    expect(utils.queryByTestId('quote-select-input')).toBeNull();
    await press(utils, FLOATING_PROMOTE_TEST_ID);

    expect(mockPromote).toHaveBeenCalledTimes(1);
    expect(mockPromote).toHaveBeenCalledWith(7, RUN_ANCHOR);
    expect(utils.getByTestId('quote-promotion-success')).toHaveTextContent(PROMOTED_NOTICE_COPY);
    expect(utils.getByTestId('quote-highlight-90')).toHaveTextContent('daily run');
  });

  it('shows a first-time reader the note over the page, then promotes the words', async () => {
    mockDismissed = false;
    const utils = await openPage();
    selectRendered(RUN);
    expect(utils.queryByTestId('promote-explainer-panel')).toBeNull();
    await press(utils, FLOATING_PROMOTE_TEST_ID);

    expect(mockPromote).not.toHaveBeenCalled();
    within(utils.getByTestId('promote-explainer-continue')).getByText('Promote the passage');
    await press(utils, 'promote-explainer-continue');
    expect(mockPromote).toHaveBeenCalledWith(7, RUN_ANCHOR);
    expect(utils.queryByTestId('quote-select-input')).toBeNull();
  });

  it('keeps Promote a quote as the keyboard path, and never shows two pills', async () => {
    const utils = await openPage();
    selectRendered(RUN);
    await press(utils, 'promote-quote-button');

    expect(utils.queryByTestId(FLOATING_PROMOTE_TEST_ID)).toBeNull();
    fireEvent(utils.getByTestId('quote-select-input'), 'selectionChange', {
      nativeEvent: { selection: { start: 0, end: 6 } },
    });
    expect(utils.getAllByTestId(FLOATING_PROMOTE_TEST_ID)).toHaveLength(1);
    await press(utils, FLOATING_PROMOTE_TEST_ID);
    expect(mockPromote).toHaveBeenCalledWith(7, { anchor_start: 0, anchor_end: 6 });
  });

  it('answers an Intimate page the way selection mode does: refused, and nothing changed', async () => {
    mockPromote.mockRejectedValueOnce({ status: 409, detail: 'quote_source_restricted' });
    const utils = await openPage();
    selectRendered(RUN);
    await press(utils, FLOATING_PROMOTE_TEST_ID);

    expect(utils.getByTestId('quote-promotion-error')).toHaveTextContent(
      /page marked Intimate stay on that page/,
    );
    expect(utils.queryByTestId('quote-highlight-90')).toBeNull();
    utils.getByTestId('quote-promotion-retry');
  });
});

describe('JournalEntryScreen -- on a phone', () => {
  it('offers no pill in read mode', async () => {
    Platform.OS = 'ios';
    const utils = await openPage();
    selectRendered(RUN);
    expect(utils.queryByTestId(FLOATING_PROMOTE_TEST_ID)).toBeNull();
  });
});
